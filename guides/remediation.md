# Khắc phục incident có người duyệt

Khi một incident mở, thành viên của organization có thể **đề xuất khắc phục**: rollback environment về một deployment trước, hoặc gọi một webhook của bạn. ForgeFlow chỉ làm việc đó **sau khi đủ người duyệt**, rồi **kiểm tra environment đã hồi phục**: hồi phục thì incident được đánh dấu đã xử lý, không thì incident vẫn mở và người liên quan nhận email.

ForgeFlow không bao giờ chạy lệnh hay URL do người đề xuất tự viết: chỉ các **action** mà owner / admin đã cấu hình sẵn cho từng environment, với đúng các tham số đã định.

| Việc                                                    | Ai làm               |
| ------------------------------------------------------- | -------------------- |
| Cấu hình action, webhook, chính sách duyệt, kill switch | Owner, admin         |
| Đề xuất, duyệt (environment thường)                     | Owner, admin, member |
| Duyệt (environment được bảo vệ)                         | Owner, admin         |
| Xem đề xuất và kết quả                                  | Mọi vai trò          |

## 1. Chuẩn bị nơi thực hiện

Chọn một trong hai cách thực hiện rollback.

### GitHub Actions

ForgeFlow chạy một workflow có sẵn trong repository của bạn (`workflow_dispatch`), qua GitHub App ForgeFlow (xem [github.md](github.md)). App cần quyền **Actions: Read and write**; nếu bản cài đặt của bạn có từ trước khi App xin quyền này, GitHub báo App yêu cầu quyền mới và bạn chấp nhận ở trang cài đặt App (**Settings → Applications → Installed GitHub Apps → ForgeFlow**, hoặc trang GitHub Apps của organization GitHub). Chưa chấp nhận thì rollback qua GitHub thất bại với lỗi 403.

Workflow cần trigger `workflow_dispatch` với các input bạn muốn nhận, và **đặt `run-name` chứa idempotency key**: nếu ForgeFlow phải thử lại sau khi đã bắt đầu workflow (worker khởi động lại giữa chừng), nó tìm run có key đó thay vì chạy lần hai.

```yaml
name: Rollback
run-name: Rollback to ${{ inputs.sha }} (${{ inputs.idempotency_key }})
on:
  workflow_dispatch:
    inputs:
      sha: { required: true, type: string }
      idempotency_key: { required: false, type: string, default: by-hand }
concurrency: { group: deploy, cancel-in-progress: false }
jobs:
  rollback:
    runs-on: ubuntu-latest
    env:
      SHA: ${{ inputs.sha }} # đưa input vào shell qua biến môi trường, kiểm tra trước khi dùng
    steps:
      - run: |
          [[ $SHA =~ ^[0-9a-f]{7,40}$ ]] || { echo "not a SHA"; exit 1; }
          ./deploy.sh "${SHA::7}"
```

Mẫu đầy đủ (deploy qua SSH, kiểm tra phiên bản sau khi chuyển): [`examples/demo-app/.github/workflows/rollback.yml`](../examples/demo-app/.github/workflows/rollback.yml). Run thành công khi workflow kết thúc `success`; ForgeFlow theo run tối đa thời hạn của action (mặc định 30 phút).

### Webhook có ký

ForgeFlow gửi `POST` tới URL của bạn. Thêm ở **Tích hợp → Webhook khắc phục → Thêm webhook** (tên, URL). **Secret ký chỉ hiện một lần**: chép ngay. Lộ secret thì bấm **Đổi secret** (secret cũ hết hiệu lực ngay, secret mới cũng chỉ hiện một lần).

Mỗi request có:

| Header                  | Giá trị                                                            |
| ----------------------- | ------------------------------------------------------------------ |
| `X-ForgeFlow-Event`     | `remediation.execute`                                              |
| `X-ForgeFlow-Timestamp` | Unix time (giây) lúc gửi                                           |
| `X-ForgeFlow-Signature` | `sha256=<hex>`: HMAC-SHA256 của `"<timestamp>.<body>"` bằng secret |
| `Idempotency-Key`       | Giống nhau ở mọi lần thử của cùng một khắc phục                    |

Body (JSON): `event`, `idempotencyKey`, `organizationId`, `recommendationId`, `action` (`name`, `type`), `incident` (`id`, `title`, `severity`), `project`, `environment`, `target` (deployment quay về: `deploymentId`, `version`, `sha`, `ref`, `deployedAt`) và `payload` (JSON cố định bạn đặt trong action).

Receiver của bạn nên:

1. Kiểm tra chữ ký và timestamp (từ chối request ký quá 5 phút) trước khi làm gì.
2. Làm đúng **một lần cho mỗi `Idempotency-Key`**: lần gửi lại trả lại kết quả cũ.
3. Trả lời trong thời hạn của action (mặc định 30 giây, tối đa 60). **2xx** là xong. **5xx, 408, 425, 429** (hay không trả lời kịp) thì ForgeFlow thử lại, tối đa 5 lần, cùng key. Mã 4xx khác là thất bại ngay.

Mẫu không phụ thuộc thư viện (Node 22): [`examples/demo-app/rollback-webhook.mjs`](../examples/demo-app/rollback-webhook.mjs) kiểm chữ ký, chống chạy trùng theo key, chạy lệnh rollback của bạn (`ROLLBACK_COMMAND`, nhận `ROLLBACK_VERSION`, `ROLLBACK_SHA`… qua biến môi trường) và trả 503 cho lần gửi lại khi lần trước còn đang chạy.

ForgeFlow chỉ gửi tới địa chỉ công khai (không gửi tới `localhost`, mạng nội bộ hay địa chỉ metadata của cloud) và không theo chuyển hướng.

## 2. Cấu hình action

Ở trang project, thẻ **Action khắc phục → Thêm action**:

- **Environment**, **Tên**, **Loại**: _Rollback deployment_ (quay về một deployment thành công trước đó của environment) hoặc _Gọi webhook_ (không cần chọn deployment).
- **Thực hiện qua**:
  - _GitHub Actions_: **Repository** (của bản cài đặt GitHub, đã gắn với project), **File workflow** (vd. `rollback.yml`), **Branch / tag** chứa file đó, **Input của workflow** (mỗi dòng `tên=giá trị`, tối đa 25) với placeholder: `{{version}}`, `{{sha}}`, `{{ref}}`, `{{deployment_id}}` của deployment quay về, `{{environment}}`, `{{incident_id}}`, `{{recommendation_id}}`, `{{idempotency_key}}`. Lưu ý: version của deployment từ GitHub là tên branch khi deploy từ branch, nên thường dùng `{{sha}}`.
  - _Webhook có ký_: **Webhook**, **Payload (JSON)** cố định, **Thời hạn trả lời (giây)**.
  - _Mô phỏng_: không thay đổi gì ở đâu; chờ **Kéo dài (giây)** rồi báo **Kết quả** thành công / thất bại. Dùng để thử luồng duyệt.
- **Kiểm tra sau khi thực hiện**:
  - _Alert của incident hết bắn_: dữ liệu của chính ForgeFlow, không cần cấu hình thêm.
  - _Gọi một URL kiểm tra_: `GET` một URL, hồi phục khi trả **Mã HTTP mong đợi** (bỏ trống: mọi mã 2xx).
  - _Truy vấn Prometheus_: một truy vấn PromQL trên nguồn dữ liệu Prometheus của organization (placeholder như truy vấn khi có incident), hồi phục khi _không trả về series nào_ hoặc _mọi giá trị dưới / trên ngưỡng_.
  - **Chờ trước lần đầu**, **Cách nhau** (≥ 10 giây), **Số lần tối đa** (≤ 20): hồi phục ở lần kiểm tra đầu tiên qua được.

Tắt một action (**Tắt**) để tạm không cho đề xuất nó; đề xuất đã duyệt mà action bị tắt hoặc bị sửa sẽ bị chặn trước khi thực hiện.

## 3. Chính sách duyệt và kill switch

**Cài đặt → Khắc phục tự động** (owner, admin):

| Thiết lập                  | Mặc định | Ý nghĩa                                                         |
| -------------------------- | -------- | --------------------------------------------------------------- |
| Số phiếu duyệt             | 1        | Environment thường; owner, admin, member duyệt được             |
| Số phiếu (được bảo vệ)     | 2        | Environment được bảo vệ (bật ở trang project); chỉ owner, admin |
| Thời hạn duyệt (phút)      | 60       | Chưa đủ phiếu khi hết hạn thì đề xuất hết hiệu lực              |
| Cho người đề xuất tự duyệt | Tắt      | Bật thì phiếu của người đề xuất được tính                       |

Chính sách được chụp lại lúc đề xuất: đổi chính sách không ảnh hưởng đề xuất đang chờ.

**Kill switch**: **Bật kill switch** (kèm lý do) dừng mọi khắc phục của organization trước khi thực hiện, kể cả đề xuất đã đủ phiếu; không nhận đề xuất và phiếu duyệt mới. **Tắt kill switch** để chạy lại. Người vận hành ForgeFlow cũng có một kill switch cho toàn hệ thống; khi nó bật, trang Cài đặt và trang đề xuất hiện lý do.

## 4. Đề xuất, duyệt, theo dõi

1. Ở trang incident, thẻ **Khắc phục → Đề xuất khắc phục**: chọn **Action** (các action đang bật của environment của incident), **Quay về deployment** (mặc định bản thành công ngay trước bản mới nhất), **Lý do**.
2. **Xem trước (dry-run)**: chính xác những gì sẽ được gửi (request, input / header / body đã điền tham số), thời hạn, cách kiểm tra, mã idempotency, số phiếu cần và những gì đang chặn. Không lưu gì.
3. **Gửi đề xuất**. Mỗi environment chỉ có một khắc phục chưa kết thúc tại một thời điểm.
4. Người duyệt mở **Phê duyệt** trên thanh điều hướng (số bên cạnh là số đề xuất đang chờ), xem kế hoạch và thẻ **Kiểm tra chính sách** rồi **Duyệt** hoặc **Từ chối** (kèm nhận xét). Thẻ đó báo trước cả những gì sẽ chặn lúc thực hiện (action bị sửa sau khi đề xuất, incident đã xử lý), để không ai duyệt một đề xuất chắc chắn bị chặn. Một người một phiếu; một phiếu từ chối là đủ để từ chối. Phiếu cuối hỏi xác nhận vì ForgeFlow thực hiện ngay sau đó. Người đề xuất (và owner, admin) có thể **Huỷ đề xuất** khi nó còn chờ duyệt.
5. Đủ phiếu, ngay trước khi thực hiện ForgeFlow **kiểm tra lại**: kill switch, action còn bật và không đổi, deployment đích còn hợp lệ, người duyệt và người đề xuất còn quyền (phiếu của người đã mất quyền không còn được tính), incident chưa được xử lý. Có gì sai thì đề xuất chuyển **Bị chặn**, không thực hiện gì.
6. Trang đề xuất cập nhật trực tiếp: **Thực hiện** (run GitHub Actions hoặc câu trả lời của webhook, số lần gọi), **Kiểm tra sức khoẻ** (từng lần kiểm tra). Kết quả:
   - **Thành công**: incident chuyển _Đã xử lý_, timeline ghi khắc phục nào đã làm việc đó.
   - **Thất bại** (action lỗi, hoặc kiểm tra không qua sau số lần tối đa): incident **vẫn mở**; người nhận theo quy tắc thông báo, người đề xuất và người duyệt nhận email.

Mọi bước (đề xuất, từng phiếu, thực hiện, kết quả, bị chặn) nằm trong timeline của incident và **Nhật ký** của organization. Từng bước chạy trên workflow engine (link **workflow run** ở cuối trang đề xuất, owner / admin), nên worker khởi động lại giữa chừng thì khắc phục tiếp tục đúng chỗ và action chỉ được thực hiện một lần.

## 5. API

Các endpoint dưới `/api/v1/organizations/<orgId>` (access token của người dùng):

| Request                                                                                  | Việc                                                     |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `GET/POST …/projects/<id>/remediation-actions`, `PATCH/DELETE …/<actionId>`              | Action                                                   |
| `GET/POST …/automation/webhooks`, `PATCH/DELETE …/<webhookId>`                           | Webhook khắc phục                                        |
| `GET/PATCH …/automation/settings`, `PUT …/automation/kill-switch`                        | Chính sách, kill switch                                  |
| `POST …/incidents/<id>/recommendations/preview`, `POST …/incidents/<id>/recommendations` | Dry-run, đề xuất                                         |
| `GET …/recommendations?status=awaiting_approval`, `GET …/recommendations/<id>`           | Danh sách, chi tiết                                      |
| `POST …/recommendations/<id>/approve` \| `reject` \| `cancel`                            | Duyệt / từ chối (header `Idempotency-Key` bắt buộc), huỷ |
| `GET …/automation-runs/<id>`                                                             | Lần thực hiện                                            |

Gửi lại approve / reject với cùng `Idempotency-Key` trả lại đúng câu trả lời lần đầu; dùng lại key đó cho phiếu khác trả 422 `IDEMPOTENCY_KEY_REUSED`.

## 6. Khi có vấn đề

| Thấy                                                                    | Làm gì                                                                                                                                                            |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Không có nút **Đề xuất khắc phục**                                      | Incident chưa gắn environment, đã xử lý, đang có một khắc phục chưa kết thúc, hoặc vai trò của bạn là viewer                                                      |
| Danh sách Action trống                                                  | Chưa có action **đang bật** cho environment của incident: owner / admin thêm ở trang project                                                                      |
| Bị chặn: _The action or what it targets changed after it was proposed…_ | Action hoặc đích của nó (webhook, workflow, deployment) đã đổi sau khi đề xuất, thẻ Kiểm tra chính sách đã báo trước: đề xuất lại để người duyệt xem kế hoạch mới |
| Thất bại: GitHub trả 403 / 404                                          | App chưa có quyền Actions: write, repository không thuộc bản cài đặt, sai tên file workflow hoặc file không có `workflow_dispatch` trên branch đã chọn            |
| Thất bại: webhook trả 401                                               | Receiver kiểm chữ ký bằng secret cũ (sau **Đổi secret**) hoặc sai cách ghép `"<timestamp>.<body>"` (phải dùng đúng body thô đã nhận)                              |
| Thất bại sau khi thực hiện xong                                         | Environment chưa hồi phục trong số lần kiểm tra: xem từng lần kiểm tra ở trang đề xuất, xử lý tay hoặc đề xuất khắc phục khác                                     |
