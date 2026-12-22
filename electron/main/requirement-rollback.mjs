import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  createRequirementCheckpoint, listRequirementCheckpoints, previewRequirementCheckpoint,
  restoreRequirementCheckpoint, readRepository,
} from './requirement-history.mjs';

const JOURNAL = 'requirement-restore.json';
const SESSIONS = 'sessions.json';
const fingerprint = item => createHash('sha256').update(JSON.stringify(item)).digest('hex');
const labels = {name:'需求名称', discussion:'需求正文、讨论与决策', draft:'需求草稿', guide:'引导内容', profile:'需求画像', notes:'补充说明', openQuestions:'待决问题', stage:'工作流位置'};
const stages = {dbDesign:'数据库表设计',codeDesign:'功能代码设计',bizFlow:'业务流程',apiFlow:'接口流程',tasks:'任务蓝图',implement:'实现记录、审查及验收'};
function describe(preview) {
  const documents = [];
  for (const [key, {before,after}] of Object.entries(preview.documents)) {
    if (key === 'stages') {
      for (const [stage,label] of Object.entries(stages)) {
        if (!isDeepStrictEqual(before?.[stage],after?.[stage])) documents.push(label);
      }
    } else if (!isDeepStrictEqual(before,after)) documents.push(labels[key] || key);
  }
  const issues = preview.issues.map(issue => issue.message);
  if (!documents.length && !preview.files.length) issues.push('此节点与当前需求内容一致，无需回滚。');
  const targetPlan = preview.documents.stages.after?.implement?.data?.queue?.workspace?.head;
  return {...preview,documents,issues,targetPlan};
}

// Both sides are persisted independently. The journal is written before Git can
// advance, so a restart can finish a proven restore without guessing the version.
export function createRollbackService({storageDir, readJson, writeJson, authorize, assertIdle, confirm}) {
  let restoring = false;
  let blocked = false;
  const epochs = new Map();
  const sessionKey = s => JSON.stringify([s.projectRoot,s.id,s.historyId || s.claudeId]);
  function maySave(data) {
    if (restoring || blocked) return false;
    return data.sessions.every(s => !epochs.has(sessionKey(s)) || epochs.get(sessionKey(s)) === s.restoreEpoch);
  }
  async function load() {
    const data = await readJson(SESSIONS,null);
    if (!Array.isArray(data?.sessions)) throw new Error('无法读取当前需求，请检查会话文件。');
    return data;
  }
  async function complete(journal) {
    const {id,original,restored,oldHead,newHead,branch} = journal;
    const saved = await load();
    const index = saved.sessions.findIndex(item => item.id === id);
    const current = saved.sessions[index];
    if (!current || current.projectRoot !== restored.projectRoot || current.claudeId !== restored.claudeId || !(await authorize(current.projectRoot))) {
      throw new Error('回滚中断后需求身份已变化，已保留恢复记录。');
    }
    const repo = await readRepository(current.projectRoot);
    if (repo.branch !== branch || repo.operation || ![oldHead,newHead].includes(repo.head)) throw new Error('回滚期间分支已改变，请先核对 Git 和恢复记录。');
    if (repo.head === newHead && current.restoreEpoch !== restored.restoreEpoch) {
      if (repo.status) throw new Error('项目有未提交的修改，无法自动完成中断的回滚。');
      if (fingerprint(current) !== original) throw new Error('回滚期间需求已变化，已停止写入。');
      saved.sessions[index] = restored;
      await writeJson(SESSIONS,saved);
    }
    if (repo.head === newHead) epochs.set(sessionKey(restored),restored.restoreEpoch);
    await writeJson(JOURNAL,null);
    return repo.head === newHead;
  }
  async function recover() {
    const journal = await readJson(JOURNAL,null);
    if (!journal) return;
    blocked = true;
    await complete(journal);
    blocked = false;
  }
  async function request(p) {
    if (blocked || restoring) throw new Error('回滚尚未结束，请稍后重试。');
    const saved = await load();
    const session = saved.sessions.find(s=>s.id === p.sessionId);
    if (!session?.projectRoot || session.claudeId !== p.claudeId || !(await authorize(session.projectRoot))) throw new Error('当前需求或项目已变化。');
    const args = {storageDir,session,repoRoot:session.projectRoot,id:p.id,token:p.token};
    if (p.action==='list') return {nodes:await listRequirementCheckpoints(args)};
    if (p.action==='create') {
      await assertIdle(session);
      const reason = String(p.reason || '手动保存').slice(0,60);
      const node = await createRequirementCheckpoint({...args,reason});
      return {node};
    }
    if (saved.activeId !== session.id) throw new Error('需求已切换，请重新打开回滚。');
    const preview = describe(await previewRequirementCheckpoint(args));
    if (p.action==='preview') return {preview};
    if (p.action!=='restore' || !p.token || preview.token!==p.token || preview.issues.length) throw new Error('不能使用此次预览，请重新核对。');
    await assertIdle(session);
    if (!await confirm(session,preview)) return {canceled:true};
    if (restoring || blocked) throw new Error('另一项回滚正在执行。');
    restoring = true;
    let journal;
    try {
      const verify = async () => {
        await assertIdle(session);
        const latest = await load();
        if (latest.activeId !== session.id || fingerprint(latest.sessions.find(s=>s.id===session.id) || null) !== fingerprint(session)) {
          throw new Error('预览后需求已变化，请重新选择节点。');
        }
      };
      await verify();
      await createRequirementCheckpoint({...args,reason:'回滚前自动备份'});
      const result = await restoreRequirementCheckpoint({...args,beforeApply:async ({session:target,oldHead,newHead,branch}) => {
        await verify();
        const restored = {...target, id:session.id, projectRoot:session.projectRoot, claudeId:session.claudeId,
          groupId:session.groupId, historyId:session.historyId || session.claudeId, restoreEpoch:randomUUID()};
        const q = restored.stages?.implement?.data?.queue;
        if (oldHead !== newHead && q && !q.delivery) q.revertedDelivery = {commit:oldHead,restoredAt:newHead};
        journal = {id:session.id, original:fingerprint(session), restored,oldHead,newHead,branch};
        await writeJson(JOURNAL,journal);
      }});
      if (!journal || !await complete(journal)) throw new Error('提交未生效，请重新预览。');
      return {session:journal.restored,commit:result.commit};
    } catch (e) {
      if (journal) {
        if (journal.newHead === journal.oldHead) {
          // A failed precondition must never be retried as a document-only restore.
          const latest = await load();
          const item = latest.sessions.find(s=>s.id===session.id);
          await writeJson(JOURNAL,null);
          if (item?.restoreEpoch === journal.restored.restoreEpoch) return {session:item};
        } else {
          blocked = true;
          const finished = await complete(journal);
          blocked = false;
          if (finished) return {session:journal.restored,commit:journal.newHead};
        }
      }
      throw e;
    } finally { restoring = false; }
  }
  return {request, recover, maySave, get locked(){ return restoring || blocked; }};
}
