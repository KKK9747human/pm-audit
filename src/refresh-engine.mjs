import { decideRefresh } from './watch.mjs';

// 刷新编排的共享决策层——server 的 handleRefresh 与 CLI 的 watch tick 是双份实现，
// 这里只收「两侧必须逐字一致」、历史上已经漂移过（server 硬编码 %6、CLI 用 fullEvery）
// 的两段：探针决策翻译，与单写者冲突重试协议。
//
// 编排外壳（项目锁、状态写回、审计走子进程还是进程内、HTTP 响应渲染 vs 日志）留在各自
// 入口——它们本来就不同，强行合并只会造出一个巨型 options bag。两个导出不直接碰文件系统，
// 副作用全部经由注入的回调，refresh-flow 的 VM 测试以真实实现执行它们。

// 探针分类结果 → 翻转决策。
//   classification.unknown        → 抛出（两侧的调用方决定本轮失败如何记账）
//   classification.ownOnly        → 只有 PM 自己的写回：跳过昂贵审计，每 fullEvery 轮兜底
//                                   一次全量（fullEvery=0 表示从不）；--fresh 旁路此分支
//   reconciledConfirmed           → 待发布的写回已向远端确认落盘：本轮不再重算，
//                                   避免确认与重算互相打架
export function tickDecision({ classification, prevSignature, nextSignature, tickCount, fullEvery, fresh = false, reconciledConfirmed = false }) {
  if (classification.unknown) throw new Error(classification.reason);
  let decision;
  if (classification.ownOnly && !fresh) {
    decision = {
      refresh: fullEvery > 0 && tickCount % fullEvery === 0,
      real: false,
      reason: classification.reason,
      ownOnly: true,
    };
  } else {
    decision = decideRefresh({
      prevSignature: prevSignature ?? null,
      nextSignature,
      fresh,
      tickCount,
      fullEvery,
    });
  }
  if (reconciledConfirmed && !decision.real) decision.refresh = false;
  return decision;
}

// 单写者冲突协议：远端比本地新（多半另一台机器写了回）→ sync → 重探针 → 全量重算 → 只重试
// 一次；再冲突就把冲突结果原样返回，交给下一轮的失败退避。
// 注入的回调：
//   sync()        → 同步远端数据包（server 用 syncProject，CLI 用 syncFromRemote）
//   probe()       → 重探远端
//   signatureOf(p)→ 探针 → 指纹（注入而非内部 import：测试用固定指纹的探针替身）
//   auditFresh(p) → 全量重算，返回 { bundle, stdout? }（server 走审计子进程，CLI 走 auditOne）
//   recordAudit(bundle, signature, probe) → 推进检查点
//   publish(bundle, signature) → 重试发布（publishPending）
// 返回 { result, bundle, stdout }：result 是发布结果（或 error 形状），bundle 是重算后的包。
export async function publishAfterConflict({ bundle, sync, probe, signatureOf, auditFresh, recordAudit, publish }) {
  try {
    const synced = await sync();
    if (synced.status === 'invalid' || synced.status === 'untrusted') {
      throw new Error(`冲突同步失败：${synced.error || synced.status}`);
    }
    const retryProbe = await probe();
    if (!retryProbe?.snapshotComplete) throw new Error('冲突同步后的远端探针不完整，等待重试');
    const retrySignature = signatureOf(retryProbe);
    const audited = await auditFresh(retryProbe, retrySignature);
    const retryBundle = audited?.bundle || null;
    if (!retryBundle) throw new Error('冲突重算未生成数据包');
    recordAudit(retryBundle, retrySignature, retryProbe);
    const result = await publish(retryBundle, retrySignature);
    return { result, bundle: retryBundle, stdout: audited.stdout ?? '' };
  } catch (err) {
    return {
      result: {
        status: 'error',
        hash: bundle?.hashes?.facts || null,
        error: String(err.message).slice(0, 300),
        code: err.code || null,
      },
      bundle: null,
      stdout: '',
    };
  }
}
