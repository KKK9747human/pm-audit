import { ghJson } from './gh.mjs';
import { pmStamp, shortHash } from './brand.mjs';

export function buildProgressNote(project, bundle) {
  const f = bundle.facts;
  const s = f.stats;
  const path = (f.criticalPath?.path || []).join('→') || '—';
  const blocked = f.nodes.filter((n) => n.state === 'blocked').slice(0, 5);
  const lines = [
    `## [PM] 进度备注`,
    '',
    pmStamp({ kind: '进度备注', project, asOf: bundle.asOf, hash: bundle.hashes.facts }),
    '',
    `- 节点：${s.nodes} 个｜完成 ${s.done}｜进行中 ${s.active}｜停滞 ${s.stale}｜阻塞 ${s.blocked}｜待启动 ${s.ready}`,
    `- 关键路径：${path}（${f.criticalPath?.len ?? '—'} 人日）`,
    `- 未关联提交分支：${(f.unlinked || []).length} 个`,
    '',
  ];
  if (blocked.length) {
    lines.push('**当前卡点**：');
    for (const n of blocked) lines.push(`- ${n.id} ${n.title}（等 ${n.blockedBy.join('/')}）`);
    lines.push('');
  }
  lines.push('> 本评论由 PM 审计台生成，只读不改代码。');
  return lines.join('\n');
}

export async function postProgressNote(project, bundle, prNumber) {
  const marker = `<!-- pm:progress=${shortHash(bundle.hashes.facts)} -->`;
  const body = `${buildProgressNote(project, bundle)}\n\n${marker}`;
  const existing = await listComments(project, prNumber);
  const mine = (Array.isArray(existing) ? existing : []).find((c) => String(c.body || '').includes(marker));
  if (mine) {
    await ghJson(`repos/${project.repo}/issues/comments/${mine.id}`, { method: 'PATCH', body: { body } });
    return { status: 'updated', pr: prNumber, comment: mine.id };
  }
  const c = await ghJson(`repos/${project.repo}/issues/${prNumber}/comments`, { method: 'POST', body: { body } });
  return { status: 'posted', pr: prNumber, comment: c?.id || null };
}


function head(project, branch) {
  const owner = project.repo.split('/')[0];
  return `${owner}:${branch}`;
}

// 异步版：gh 有 30 秒超时，同步调用会停摆单线程 HTTP 服务（/api/link、watchOnce 都在请求路径上）。
export async function findOpenPr(project, branch) {
  try {
    const prs = await ghJson(`repos/${project.repo}/pulls?state=open&per_page=100`, { retries: 2 });
    const target = head(project, branch).toLowerCase();
    return (Array.isArray(prs) ? prs : []).find(
      (p) => `${p.head.label}`.toLowerCase() === target || `${p.head.repo?.owner?.login}:${p.head.ref}`.toLowerCase() === target,
    ) || null;
  } catch {
    return null;
  }
}

async function listComments(project, number) {
  try {
    return await ghJson(`repos/${project.repo}/issues/${number}/comments?per_page=100`, { retries: 2 });
  } catch {
    return [];
  }
}

export async function postWatchComment(project, { branch, sha, body }) {
  const pr = await findOpenPr(project, branch);
  if (!pr) return { status: 'no-pr', branch };
  const marker = `<!-- pm:watch=${branch}@${sha.slice(0, 7)} -->`;
  const text = `${body}\n\n${marker}`;
  const existing = await listComments(project, pr.number);
  const mine = (Array.isArray(existing) ? existing : []).find((c) => String(c.body || '').includes(marker));
  if (mine) {
    await ghJson(`repos/${project.repo}/issues/comments/${mine.id}`, { method: 'PATCH', body: { body: text } });
    return { status: 'updated', pr: pr.number, comment: mine.id };
  }
  const c = await ghJson(`repos/${project.repo}/issues/${pr.number}/comments`, { method: 'POST', body: { body: text } });
  return { status: 'posted', pr: pr.number, comment: c?.id || null };
}

export async function postNodeLink(project, { node, branch, message }) {
  const pr = await findOpenPr(project, branch);
  if (!pr) return { status: 'no-pr', branch };
  const marker = `<!-- pm:node=${node} -->`;
  const text = message || `${marker}\n\n_[PM] 已把该分支的提交归位到节点 ${node}。_`;
  const c = await ghJson(`repos/${project.repo}/issues/${pr.number}/comments`, { method: 'POST', body: { body: text } });
  return { status: 'posted', pr: pr.number, comment: c?.id || null };
}

// 生成给人复制粘贴的命令串：值里的 shell 元字符一律换成单引号、控制字符变空格，
// 切断「恶意仓库文档 → LLM 生成的计划标题/分支名 → 用户照抄进终端」的注入链。
export function shellSafe(value) {
  return String(value ?? '').replace(/[`"$\\]/g, "'").replace(/[\r\n\0]/g, ' ');
}

export async function linkCommand(project, { node, branch }) {
  const pr = await findOpenPr(project, branch);
  if (!pr) return { status: 'no-pr', branch };
  return {
    status: 'ok',
    pr: pr.number,
    command: `gh pr comment ${shellSafe(pr.number)} --repo ${shellSafe(project.repo)} --body "<!-- pm:node=${shellSafe(node)} -->"`,
  };
}
