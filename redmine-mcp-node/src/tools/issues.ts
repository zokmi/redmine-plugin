import { flattenRef, isObject, mapRecords, neutralizeUntrustedMarkers, object, paginated, wrapUntrusted, type JsonObject } from '../formatting.js';
import { formatIssueDetail, formatIssueRow, formatIssueSubjectRow, selectedCustomFields } from '../issue-formatting.js';
import { formatIssueSection } from '../issue-section.js';
import { attachUploads, issuePayload, uncheckedFields, verifyCreatedIssue, verifyPayload, warningFor } from '../issue-writes.js';
import { journalSnapshots } from '../journal-snapshots.js';
import { clampLimit, fanOut, redactSiteSecret, requestJson, requestObject, type SiteRegistry } from '../sites.js';
import { contracts, defaultJournalLimit, featureDataLocation, listColumns } from '../tool-contracts.js';
import { ToolError, type ToolRegistry } from '../tool-registry.js';
import { TransportError } from '../transport.js';
import { safeWrite } from '../safe-write.js';
import { searchSimilar } from '../similar-issues.js';
import { dailyBrief } from '../daily-brief.js';

const ALLOWED_INCLUDES = ['journals', 'attachments', 'relations', 'children', 'watchers'];
const MAX_TOTAL_ROWS = 200;
// These changes can affect ancestor rollups or move a child between parents.
const hierarchyFields = new Set(['parent_issue_id', 'start_date', 'due_date', 'priority_id', 'done_ratio', 'status_id']);
const createNextStep =
  '已獲授權且有查證事實才發布 bug 診斷（stage=diagnose）或 change 評估（stage=assess），用 add_issue_note。' +
  '經授權用 update_issue 將驗收、待確認及 feature 評估與修正寫入概述。' +
  featureDataLocation + '另建子單須明確授權。';

const referenceColumns = new Set(['status', 'tracker', 'assigned_to', 'project', 'priority', 'author']);

// Project only requested scalar columns. Keep the same escaping and reference labels
// as the full issue formatters without reading an unrelated description or collection.
function issueColumn(raw: JsonObject, name: string): unknown {
  if (referenceColumns.has(name)) return flattenRef(raw[name]);
  if (name === 'subject') return wrapUntrusted(raw.subject);
  if (name === 'parent_id') return object(raw.parent).id ?? null;
  return raw[name] ?? null;
}

function selectIssueColumns(raw: JsonObject, fields: string[]): JsonObject {
  const result: JsonObject = { id: raw.id ?? null };
  for (const name of fields) if (name !== 'id') result[name] = issueColumn(raw, name);
  return result;
}

export function registerIssues(tools: ToolRegistry, sites: SiteRegistry, timeoutMs?: number): void {
  const snapshots = journalSnapshots(sites);
  tools.register(contracts.list_issues, async ({
    daily_brief, time_zone, verification_status_ids,
    site, limit, output, count_only, ids_only, subjects_only, fields, subject_keyword: subject, similar_to: similar, custom_field_filters: filters, ...queryFields
  }, signal) => {
    if (daily_brief) {
      const {offset,...extra} = queryFields;
      if (output !== 'rows' || count_only || ids_only || subjects_only || fields || subject != null || filters ||
          similar != null || limit !== 25 || offset !== 0 || Object.values(extra).some(value => value != null)) {
        throw new ToolError('daily_brief 不可搭配其他篩選、分頁或輸出模式');
      }
      return dailyBrief(sites.resolve(site),time_zone,verification_status_ids,signal,timeoutMs);
    }
    if (time_zone != null || verification_status_ids != null) throw new ToolError('摘要參數需要 daily_brief=true');
    if (similar != null) {
      const {project_id, offset, ...extra} = queryFields;
      if (!site?.trim() || !project_id || !/^[a-zA-Z0-9_-]+$/.test(project_id)) {
        throw new ToolError('similar_to 需要明確 site 和 project_id');
      }
      if (!similar.trim() || similar.length > 1024) throw new ToolError('similar_to 需要 1 至 1024 字元的主旨');
      if (output !== 'rows' || count_only || ids_only || subjects_only || fields || subject != null || filters ||
          limit !== 25 || offset !== 0 || Object.values(extra).some(value => value != null)) {
        throw new ToolError('similar_to 不可搭配其他篩選、分頁或輸出模式');
      }
      const result = await fanOut(sites.resolve(site), (target, inner) =>
        searchSimilar(target, project_id, similar, inner), {signal,timeoutMs});
      const data = object(result.payload[site]);
      return {sites:{[site]:data.complete === undefined ?
        {project_id,complete:false,issues:[],warnings:[data.error ?? '搜尋失敗']} : data}};
    }
    if (count_only && output === 'table') throw new ToolError('count_only 不可併用 table');
    if (count_only && (ids_only || subjects_only || fields)) throw new ToolError('count_only 不可併用 ids_only、subjects_only 或 fields');
    if (ids_only && subjects_only) throw new ToolError('ids_only 與 subjects_only 請擇一使用');
    if (fields && (ids_only || subjects_only)) throw new ToolError('fields、ids_only 與 subjects_only 請擇一使用');
    const columns = output !== 'table' ? undefined : fields ? ['id', ...fields.filter(key => key !== 'id')] :
      ids_only ? ['id'] : subjects_only ? ['id', 'subject'] : listColumns;
    let formatRow = subjects_only ? formatIssueSubjectRow : formatIssueRow;
    if (fields) formatRow = issue => selectIssueColumns(issue, fields);
    const targets = sites.resolve(site);
    const requested = count_only ? 1 : clampLimit(limit);
    const effective = targets.size <= 1 ? requested : Math.min(requested, Math.ceil(MAX_TOTAL_ROWS / targets.size));
    const query = Object.fromEntries(Object.entries(queryFields).filter(([, value]) => value !== null));
    query.limit = effective;
    if (count_only) query.offset = 0;
    if (subject) query.subject = '~' + subject;
    if (filters) for (const [key, value] of Object.entries(filters)) query['cf_' + key] = value;
    const result = await fanOut(targets, async (target, signal) => {
      const raw = await requestObject(target, 'GET', '/issues.json', { signal, query });
      if (count_only) return { total_count: raw.total_count ?? null };
      const rows = columns ? mapRecords(raw.issues, row => columns.map(key => issueColumn(row, key))) :
        mapRecords(raw.issues, ids_only ? ({ id }) => ({ id: id ?? null }) : formatRow);
      return paginated(raw, 'issues', rows);
    }, { signal, timeoutMs });
    return {
      sites: result.payload,
      ...(columns && { columns: [...columns] }),
      ...(count_only && { count_only: true }),
      ...(ids_only && { ids_only: true }),
      ...(subjects_only && { subjects_only: true }),
      ...(effective < requested && {
        limit_per_site: effective,
        limit_reduced_for_multi_site: true,
        hint: `查詢了 ${targets.size} 個站台，為控制回傳量已把每站筆數調降為 ${effective}；需要更多結果請指定 site 或收斂篩選條件。`,
      }),
    };
  });

  tools.register(contracts.get_issue, async ({ issue_id, site, include, description_section, description_only, fields, custom_field_ids, journals_snapshot: token, ...options }, signal) => {
    const section = description_section?.trim();
    if (description_section != null) {
      if (description_only) throw new ToolError('description_only 與 description_section 請擇一使用');
      if (!section || /[\r\n]/.test(description_section)) throw new ToolError('description_section 須為單行非空白標題');
    }
    const hasDetailOptions = include?.length || options.summary || options.journals_only || options.journal_fields || options.compact_journal_values ||
      token !== null || options.journals_offset !== 0 || options.journals_limit !== defaultJournalLimit;
    if (custom_field_ids != null && (!custom_field_ids.length || hasDetailOptions || fields || description_only || description_section != null)) {
      throw new ToolError('custom_field_ids 至少選一個 id，不可併用其他欄位、摘要、概述或歷程模式');
    }
    const fieldIds = custom_field_ids == null ? null : new Set(custom_field_ids.map(String));
    if (fields && (hasDetailOptions || description_only || description_section != null)) {
      throw new ToolError('fields 不可併用摘要、概述模式、關聯或歷程分頁');
    }
    if ((description_only || section) && hasDetailOptions) {
      throw new ToolError(`${description_only ? 'description_only' : 'description_section'} 不可併用 summary、include 或歷程分頁`);
    }
    const invalid = (include ?? []).filter((name) => !ALLOWED_INCLUDES.includes(name)).map(neutralizeUntrustedMarkers);
    if (invalid.length) {
      throw new ToolError(`不支援的 include 值：${invalid.join(', ')}；可用值為 ${ALLOWED_INCLUDES.join(', ')}`);
    }
    const hasJournals = include?.includes('journals') ?? false;
    if (options.journals_only && !hasJournals) {
      throw new ToolError('journals_only 需要 include 包含 journals');
    }
    if (options.journal_fields && !hasJournals) {
      throw new ToolError('journal_fields 需要 include 包含 journals');
    }
    if (options.compact_journal_values && !hasJournals) {
      throw new ToolError('compact_journal_values 需要 include 包含 journals');
    }
    const query = include?.length ? { include: include.join(',') } : {};
    const targets = sites.resolve(site);
    if (token !== null && targets.size !== 1) throw new ToolError('跨站結果各有自己的歷程快照，續讀時請指定該快照的 site');
    const includes = (token !== null || hasJournals) && include && include.length > 1
      ? [...new Set(include)].sort().join(',') : include?.[0] ?? '';
    const result = await fanOut(targets, async (target, signal) => {
      const load = async () => {
        const raw = await requestObject(target, 'GET', `/issues/${issue_id}.json`, { signal, query });
        if (!isObject(raw.issue)) throw new Error('Invalid issue response');
        return raw.issue;
      };
      if (fieldIds) return selectedCustomFields(await load(), fieldIds);
      if (fields) {
        const issue = await load();
        const selected = selectIssueColumns(issue, fields);
        if (!Object.hasOwn(selected, 'updated_on')) selected.updated_on = issue.updated_on ?? null;
        return selected;
      }
      if (section) return formatIssueSection(await load(), section);
      if (description_only) {
        const issue = await load();
        return { id: issue.id ?? null, updated_on: issue.updated_on ?? null, description_only: true, description: wrapUntrusted(issue.description) };
      }
      if (token === null && !hasJournals) return formatIssueDetail(await load(), options);
      return snapshots.page({ site: target, issueId: issue_id, includes }, token, signal, load,
        (issue, journals) => formatIssueDetail(issue, options, journals));
    }, { signal, timeoutMs, noneOnNotFound: true });
    return { issue_id, found_in: result.foundIn, sites: result.payload };
  });

  tools.register(contracts.create_issue, async (args, signal) => {
    const { site, uploads, compact_verification, ...fields } = args;
    const [siteName, target] = sites.resolveForWrite(site);
    if (!fields.subject.trim()) throw new ToolError('subject 不可為空白');
    const issue = issuePayload(fields);
    const attached = attachUploads(issue, uploads);
    return safeWrite({ tool: 'create_issue', siteName, target, signal, issue,
      defaultAssignee: fields.assigned_to_id == null }, args, async () => {
      const raw = await requestObject(target, 'POST', '/issues.json', { signal, body: { issue } })
        .finally(() => snapshots.invalidate(target));
      const created = object(raw.issue);
      const verified = await verifyCreatedIssue(issue, created, compact_verification, async id =>
        object((await requestObject(target, 'GET', '/projects/' + id + '.json', {signal})).project));
      const warning = verified.unchecked.includes('project_id')
        ? '無法確認 project_id，請核對已建立的工單與其他欄位，勿重送。'
        : 'ignored' in verified && verified.ignored.length
          ? verified.ignored.map(item => item.field).join('、') + ' 未套用，請核對已建立的工單，勿重送。'
          : undefined;
      return {
        site: siteName, id: created.id ?? null, subject: wrapUntrusted(created.subject),
        uploads: attached, verified, next_step: createNextStep, ...(warning && {warning}),
      };
    });
  });

  tools.register(contracts.update_issue, async (args, signal) => {
    const { issue_id, site, notes, uploads, compact_verification, ...fields } = args;
    const [siteName, target] = sites.resolveForWrite(site);
    const issue = issuePayload(fields);
    if (notes?.trim()) issue.notes = notes;
    attachUploads(issue, uploads);
    const keys = Object.keys(issue).sort();
    if (!keys.length) throw new ToolError('至少要提供一個要更新的欄位');
    const path = `/issues/${issue_id}.json`;
    const affectedIssue = keys.some(key => hierarchyFields.has(key)) ? undefined : issue_id;
    return safeWrite({ tool: 'update_issue', siteName, target, signal, issue,
      id: issue_id }, args, async () => {
      await requestJson(target, 'PUT', path, { signal, body: { issue } })
        .finally(() => snapshots.invalidate(target, affectedIssue, keys.includes('subject')));
      const unchecked = uncheckedFields(issue, keys);
      let verified: ReturnType<typeof verifyPayload>;
      if (keys.length === unchecked.length) {
        verified = { applied: [], ignored: [], unchecked };
      } else {
        try {
          const raw = await requestObject(target, 'GET', path, { signal });
          const actual = object(raw.issue);
          verified = (actual.id !== undefined || args.idempotency_key != null) && actual.id !== issue_id
            ? { error: '寫入已送出，但回查工單編號不符，請核對原單，勿重送。', unchecked }
            : verifyPayload(issue, actual, compact_verification, unchecked);
        } catch (error) {
          // The update succeeded. Keep the write result even when the later verification fails.
          const detail = error instanceof TransportError
            ? redactSiteSecret(error.message, target.settings)
            : '查詢此站台時發生非預期錯誤';
          verified = { error: `寫入已送出，但回查以確認結果時失敗：${detail}`, unchecked };
        }
      }
      return {
        site: siteName, issue_id, updated: true, fields: keys, verified, ...warningFor(verified, compact_verification),
      };
    });
  });

  tools.register(contracts.add_issue_note, async (args, signal) => {
    const { issue_id, site, notes, private_notes, uploads } = args;
    const [siteName, target] = sites.resolveForWrite(site);
    if (!notes.trim()) throw new ToolError('notes 不可為空白');
    const issue: JsonObject = { notes, ...(private_notes && { private_notes }) };
    const attached = attachUploads(issue, uploads);
    return safeWrite({ tool: 'add_issue_note', siteName, target, signal, issue,
      id: issue_id }, args, async () => {
      await requestJson(target, 'PUT', `/issues/${issue_id}.json`, { signal, body: { issue } })
        .finally(() => snapshots.invalidate(target, issue_id));
      return { site: siteName, issue_id, note_added: true, uploads: attached };
    });
  });
}
