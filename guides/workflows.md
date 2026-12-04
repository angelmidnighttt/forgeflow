# Workflow: việc nền nhiều bước

Một số việc của ForgeFlow chạy nền qua nhiều bước, có khi kéo dài nhiều giờ: **thu thập bằng chứng** khi incident mở (mỗi truy vấn metric / log / trace là một bước) và **khắc phục incident** (chờ duyệt, thực hiện action, kiểm tra environment đã hồi phục; xem [remediation.md](remediation.md)). Các việc này chạy trên **workflow engine** của ForgeFlow: kết quả mỗi bước được lưu ngay khi bước xong, nên một worker chết hay một lần deploy giữa chừng không làm mất việc. Worker khác nhận lại và chạy tiếp đúng chỗ, không chạy lại các bước đã xong.

## 1. Trang Workflow

Owner và admin của organization mở **Workflow** trên thanh điều hướng.

**Danh sách run**: mỗi lần một việc nền chạy là một _run_. Lọc theo trạng thái (kèm số run mỗi trạng thái); danh sách tự làm mới mỗi 10 giây.

| Trạng thái          | Ý nghĩa                                                                        |
| ------------------- | ------------------------------------------------------------------------------ |
| Chờ chạy            | Đến lượt nhưng chưa có worker nhận, hoặc đang chờ tới giờ thử lại một bước lỗi |
| Đang chạy           | Một worker đang chạy nó                                                        |
| Đang chờ giờ        | Tạm dừng tới một thời điểm (không chiếm worker)                                |
| Chờ tín hiệu        | Chờ một tín hiệu từ bên ngoài (ví dụ một lượt duyệt), có thể kèm thời hạn      |
| Xong / Lỗi / Đã huỷ | Đã kết thúc; run kết thúc được giữ 30 ngày                                     |

**Trang một run** (bấm tên workflow): các bước theo thứ tự với số lần thử, thời gian chạy, lỗi và kết quả (bí mật được che, kết quả dài được cắt bớt); các tín hiệu đã gửi tới; đầu vào và kết quả của run; diễn biến (worker nhận, bước lỗi và thử lại, tạm dừng, nhận tín hiệu…). Trang tự làm mới khi run chưa xong.

Từ thẻ **Bằng chứng** của một incident, link **Xem từng bước** mở run thu thập bằng chứng của nó; trang một đề xuất khắc phục có link tới run khắc phục của nó (run này chờ tín hiệu `approval` tới khi đủ phiếu duyệt hoặc hết hạn: duyệt ở trang **Phê duyệt**, đừng gửi tín hiệu tay).

### Điều khiển

- **Huỷ run**: có hiệu lực ở ranh giới bước kế tiếp; bước đang chạy chạy xong trước, và các bước dọn dẹp của workflow (nếu có) vẫn chạy. Không hoàn tác được.
- **Chạy lại** (run lỗi): các bước đã xong giữ nguyên kết quả, chỉ bước lỗi và các bước sau nó chạy. Dùng khi lỗi đã được khắc phục (ví dụ nguồn dữ liệu đã sửa xong).
- **Gửi tín hiệu**: cho run đang chờ một tín hiệu (tên điền sẵn theo tín hiệu run đang chờ), kèm nội dung JSON nếu cần.

Mỗi lần huỷ, chạy lại, gửi tín hiệu đều ghi vào **Nhật ký** của organization.

## 2. Viết một workflow (cho người phát triển ForgeFlow)

Engine nằm ở `packages/workflow-engine`; workflow của ForgeFlow ở `apps/api` (ví dụ `modules/telemetry/investigation-workflow.service.ts`) và được chạy bởi process `workflow-worker`.

### Khai báo và chạy

```ts
// Ref: nơi bắt đầu workflow và worker cùng import (không kéo theo phụ thuộc của handler).
export const remediationWorkflow = defineWorkflow({
  name: 'remediation',
  version: 1,
  queue: 'default',
  input: z.object({ recommendationId: z.uuid() }),
  deadline: '24h', // quá hạn: run lỗi (deadline_exceeded)
});

// Handler, đăng ký với worker (WorkflowWorkerService).
export const remediation = implementWorkflow(remediationWorkflow, async (ctx, input) => {
  const rec = await ctx.step('validate', () => validate(input.recommendationId));
  const vote = await ctx.waitForSignal<{ approved: boolean }>('approval', { timeout: '4h' });
  if (vote.timedOut || !vote.payload.approved) return { outcome: 'not_approved' };

  await ctx.step('execute', ({ idempotencyKey }) => execute(rec, { idempotencyKey }), {
    retry: { maxAttempts: 5, initialDelay: '5s', maxDelay: '2m' },
    timeout: '2m',
  });
  for (let i = 0; i < 10; i += 1) {
    if (await ctx.step(`verify-${i}`, () => healthy(rec))) return { outcome: 'resolved' };
    await ctx.sleep(`verify-wait-${i}`, '30s');
  }
  return { outcome: 'escalated' };
});
```

Bắt đầu, gửi tín hiệu, huỷ, chạy lại: **trong transaction của bạn, có tenant context**. Dữ liệu domain và run cùng commit hoặc cùng rollback.

```ts
await database.withTenant({ organizationId, userId }, async (tx) => {
  const rec = await createRecommendation(tx, data);
  const started = await startWorkflow(
    tx,
    remediationWorkflow,
    { recommendationId: rec.id },
    {
      id: `remediation:${rec.id}`, // id cố định: bắt đầu lại trả 'existing', không tạo run thứ hai
      concurrencyKey: `target:${rec.targetId}`, // tối đa 1 run chưa xong mỗi key trong organization
    },
  );
  if (started.status === 'busy') throw conflict(started.activeRunId);
});

await signalWorkflow(
  tx,
  `remediation:${rec.id}`,
  'approval',
  { approved: true },
  {
    dedupKey: `approval:${approvalId}`, // gửi lại cùng key: 'duplicate', không thành 2 tín hiệu
  },
);
```

### Quy tắc determinism

Mỗi lần worker chạy lại một run (sau sleep, tín hiệu, lỗi, worker chết), handler chạy **lại từ đầu**; bước đã xong trả kết quả đã lưu thay vì chạy lại. Vì vậy:

1. **Mọi I/O và mọi giá trị không xác định nằm trong `ctx.step`**: gọi DB, HTTP, `Date.now()`, `Math.random()`, `randomUUID()`. Ngoài step dùng `ctx.now()` và `ctx.uuid()` (được lưu như một bước).
2. **Key của bước là duy nhất trong một run**; trong vòng lặp gắn chỉ số (`verify-${i}`). Không dùng key bắt đầu bằng `signal:`, `now:`, `uuid:` hay `__` (của engine).
3. **Thứ tự các bước giống nhau mọi lần chạy** với cùng đầu vào và cùng kết quả bước. Chạy song song bằng `Promise.all` được: thứ tự là thứ tự gọi `ctx.step`.
4. **Kết quả bước là JSON** (không `Date`, `Map`, class) và nhỏ: kết quả mỗi bước, và của run, tối đa 1 MiB ở ForgeFlow (quá thì run lỗi `output_too_large`).
5. **Đổi thứ tự hay loại bước thì tăng `version`** và giữ handler cũ trong worker tới khi run của version cũ kết thúc. Quên tăng: run cũ lỗi `non_determinism` (có cảnh báo) thay vì chạy sai.
6. Đừng bắt chung mọi lỗi rồi nuốt: lỗi `StepFailedError` (bước hết lượt thử) và `WorkflowCancelledError` (bị huỷ) dùng để dọn dẹp rồi **ném lại**.

```ts
try {
  await ctx.step('apply', () => apply(rec));
} catch (error) {
  await ctx.step('mark-failed', () => markFailed(rec)); // dọn dẹp, cũng là một bước
  throw error;
}
```

### Idempotency

Bảo đảm của engine là **mỗi bước được ghi hoàn tất đúng một lần**, nhưng bản thân hàm của bước có thể chạy **hơn một lần**: worker chết sau khi gọi ra ngoài nhưng trước khi kịp lưu kết quả thì worker khác chạy lại bước đó. Mỗi bước có side effect phải chịu được việc chạy lại:

- truyền `idempotencyKey` (`<runId>:<stepKey>`, không đổi giữa các lần thử) cho hệ thống bên kia nếu nó hỗ trợ;
- hoặc ghi có điều kiện: `INSERT … ON CONFLICT DO NOTHING`, `UPDATE … WHERE status = 'pending'`;
- hoặc kiểm tra trước khi làm (đã gửi chưa?) trong cùng bước.

Bước nhận `attempt` và `maxAttempts`: bước thu thập bằng chứng dùng chúng để chỉ lưu kết quả lỗi ở lần thử cuối. Lỗi không nên thử lại: ném `NonRetryableError`. Bước quá `timeout` bị huỷ qua `signal` (AbortSignal): truyền nó cho `fetch` và các lời gọi khác.

### Kiểm thử

Test tích hợp chạy một `WorkflowWorker` thật trên database test với một queue riêng, rồi gọi `worker.runOnce()` cho tới khi run xong (xem `packages/workflow-engine/test`). Không đổi `wf.clock` trong test (nó dời giờ của mọi file test đang chạy song song): muốn "tua" một run, dời `wake_at` / `available_at` của riêng run đó.

## 3. Vận hành

- Process `workflow-worker` (service riêng trong `infra/production/compose.yml`, cùng image với api): `WORKFLOW_CONCURRENCY` run cùng lúc (mặc định 4), `WORKFLOW_RETENTION_DAYS` ngày giữ run đã kết thúc (mặc định 30). Thêm worker: chạy thêm process, chúng không bao giờ chạy trùng một run. `WORKFLOW_QUEUES` (vd. `remediation`) cho một worker chỉ nhận run của các queue đó (mặc định mọi queue: `default` cho bằng chứng, `remediation` cho khắc phục); `WORKFLOW_LEASE_SECONDS` (mặc định 30) là thời gian một run thuộc về worker đang giữ khi không có heartbeat.
- Log: `forgeflow-logs --follow workflow-worker`; mọi dòng trong lúc chạy run có `run_id`, trong bước có thêm `step_key`. Trace trong Jaeger: span `workflow <tên>` nối vào trace đã bắt đầu nó, mỗi lần thử bước là một span con.
- Metric ở `workflow-worker:9464/metrics` (`wf_runs`, `wf_queue_lag_seconds`, `wf_step_duration_seconds`, `wf_step_retries_total`, `wf_lease_lost_total`, `wf_nondeterminism_total`, `wf_runs_finished_total`), Prometheus của ForgeFlow lưu 15 ngày. Cảnh báo email tới `OPS_ALERT_EMAILS`: worker không trả lời, queue chờ lâu, nhiều run đổi worker, run lỗi tăng, non-determinism. Xem Prometheus / Alertmanager qua SSH tunnel: `ssh -L 9090:127.0.0.1:9090 -L 9093:127.0.0.1:9093 root@<server>`.
