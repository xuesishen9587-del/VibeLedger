import { useResource } from "../lib/context";
import { Button } from "./ui";

type Summary = { since: string; corrected: number; account: number; category: number };

export function ExpenseLearning() {
  const { data, loading, error, reload } = useResource<Summary>("/expenses/learning");
  return (
    <section aria-label="从纠正中学习" className="expense-learning">
      <h3>从纠正中学习</h3>
      {loading && <p className="muted">正在核对已纠正的消费…</p>}
      {error && (
        <p>暂时无法读取纠正记录。 <Button onClick={reload}>重新查询</Button></p>
      )}
      {data && data.since && (
        <>
          <p className="muted">识别新截图时，会参考全家自 {data.since} 起的纠正记录。</p>
          <dl className="learning-counts">
            <div><dt>涉及消费</dt><dd>{data.corrected} 笔</dd></div>
            <div><dt>改过账户</dt><dd>{data.account} 笔</dd></div>
            <div><dt>改过分类</dt><dd>{data.category} 笔</dd></div>
          </dl>
          <p className="muted">同一笔可能改过两项。只统计实际改动过且仍有效的记录。</p>
        </>
      )}
      <details>
        <summary>怎样让下次识别更准？</summary>
        <p>在「待处理」或「日常支出」里改对账户和分类，确认保存即可。第一次纠正可用于提示，至少两张不同截图的纠正一致时才会自动填入。</p>
        <p>全家共用分类偏好。付款账户只参考同一上传者、同一消费币种的记录。如果只有用途相同，需三笔一致才会填入账户。</p>
        <p>本次明确指定的分类和付款凭据优先，遇到矛盾会请你核对。再次修改以最新选择为准，作废后不再参考。系统不会自动修改旧账。</p>
      </details>
    </section>
  );
}
