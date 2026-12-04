# Changelog

Mọi thay đổi đáng chú ý của ForgeFlow được ghi ở đây. Định dạng theo [Keep a Changelog](https://keepachangelog.com/vi/1.1.0/).

## [Unreleased]

## [v0.6] — 2026-12-04

Khắc phục incident có người duyệt: rollback một environment về deployment trước qua GitHub Actions hoặc webhook có ký, chỉ sau khi đủ người duyệt, kiểm tra lại ngay trước khi chạy, rồi xác minh environment đã hồi phục trước khi đánh dấu incident đã xử lý. Kill switch dừng mọi khắc phục.

### Thêm

- **Khắc phục incident có người duyệt** (Phase 6, `guides/remediation.md`): owner / admin cấu hình sẵn **action** cho từng environment của project (chỉ `rollback_deployment` và `call_webhook`; không endpoint nào nhận lệnh hay URL từ người đề xuất). Ở trang incident, thành viên xem **dry-run** (chính xác request sẽ gửi, input đã điền tham số, cách kiểm tra, số phiếu cần, những gì đang chặn) rồi đề xuất; mỗi environment một khắc phục chưa kết thúc. Duyệt / từ chối bắt buộc `Idempotency-Key` (gửi lại cùng key → cùng câu trả lời), một người một phiếu, có thời hạn; phiếu cuối là một UPDATE nguyên tử và tín hiệu cho workflow trong cùng transaction (hai người duyệt cùng lúc chỉ một lần chuyển trạng thái, test #3). Ngay trước khi chạy ForgeFlow kiểm tra lại kill switch, action còn bật và không đổi, deployment đích, quyền hiện tại của người duyệt và người đề xuất, incident chưa xử lý; có vấn đề thì chặn và ghi lý do. Sau khi chạy, kiểm tra sức khoẻ (alert của incident hết bắn, một URL trả đúng mã, hoặc một truy vấn Prometheus) nhiều lần: hồi phục thì incident chuyển đã xử lý, không thì incident vẫn mở và email báo người nhận theo quy tắc, người đề xuất, người duyệt (test #6). Mọi bước vào timeline và nhật ký.
- **Thực hiện qua**: GitHub Actions (`workflow_dispatch` một workflow file, branch và input đặt sẵn với placeholder `{{sha}}`, `{{version}}`, `{{idempotency_key}}`…; ForgeFlow theo run tới khi xong và tìm lại run đã bắt đầu qua idempotency key trong `run-name` thay vì chạy lần hai), **webhook có ký** (integration mới ở trang Tích hợp: HMAC-SHA256 của `"<timestamp>.<body>"`, `Idempotency-Key`, thử lại 5xx / 429 / timeout tối đa 5 lần cùng key; secret chỉ hiện một lần, đổi được), và **mô phỏng** (không đổi gì, để thử luồng). Gọi ra ngoài qua cùng lớp chống SSRF với nguồn dữ liệu telemetry.
- **Chính sách duyệt** của organization (Cài đặt → Khắc phục tự động): mặc định 1 phiếu cho environment thường, 2 phiếu của owner / admin cho environment được bảo vệ, người đề xuất không tự duyệt, hết hạn sau 60 phút; đổi được 1–5 phiếu, 5–1440 phút. **Kill switch** của organization (owner / admin, kèm lý do) và của toàn hệ thống (`npm run kill-switch -- on "<lý do>"`, trên server `forgeflow-compose run --rm kill-switch on "<lý do>"`; api chỉ đọc): bật là không nhận đề xuất, phiếu mới và không thực hiện khắc phục nào, kể cả đã duyệt.
- **Trang Phê duyệt** (số đề xuất chờ duyệt cạnh tên trên thanh điều hướng) và trang một đề xuất: kế hoạch, kiểm tra chính sách (báo trước cả những gì sẽ chặn lúc thực hiện: action đã sửa sau khi đề xuất, incident đã xử lý), phiếu và nhận xét, nút Duyệt / Từ chối (phiếu cuối hỏi xác nhận), lần thực hiện (run GitHub, câu trả lời của webhook, từng lần kiểm tra sức khoẻ), link tới workflow run; cập nhật trực tiếp.
- Workflow `remediation` trên queue riêng `remediation`: chờ duyệt bằng tín hiệu có thời hạn, thực hiện một lần cho mỗi idempotency key, theo dõi và kiểm tra bằng `sleep` bền; worker bị kill lúc chờ duyệt hay lúc thực hiện thì chạy tiếp đúng chỗ. `WORKFLOW_QUEUES` cho một worker chỉ nhận một số queue; `WORKFLOW_LEASE_SECONDS` chỉnh thời gian giữ run.
- `examples/demo-app`: `rollback-webhook.mjs` (receiver mẫu: kiểm chữ ký, một lần mỗi key, chạy `ROLLBACK_COMMAND`; có test) và `.github/workflows/rollback.yml` (rollback qua SSH như deploy, kiểm tra phiên bản sau khi chuyển). `guides/remediation.md`, `apps/api/http/remediation.http`.
- `ALLOW_PRIVATE_ADDRESSES` cho máy dev: thử rollback tới script ở `127.0.0.1`. Api từ chối khởi động nếu bật ở production.

### Thay đổi

- GitHub App ForgeFlow xin thêm quyền **Actions: write**, chỉ dùng để chạy workflow rollback đã cấu hình sẵn khi một khắc phục được duyệt.

### Cần làm khi nâng cấp server

- Không cần đổi `.env` (tuỳ chọn: `WORKFLOW_QUEUES`, `WORKFLOW_LEASE_SECONDS`). Không đặt `ALLOW_PRIVATE_ADDRESSES`: api từ chối khởi động với nó ở production.
- GitHub: ở trang cài đặt GitHub App ForgeFlow, đổi quyền **Actions** thành **Read and write**; mỗi bản cài đặt (vd. repository demo-app) phải chấp nhận quyền mới thì rollback qua GitHub Actions mới chạy được. Repository demo-app thêm `.github/workflows/rollback.yml` (dùng chung biến / secret với `deploy.yml`).
- Migration 0029, 0030 (bảng khắc phục, chính sách, kill switch toàn hệ thống, RLS) tự chạy khi deploy. Service `kill-switch` (profile `jobs`) chỉ chạy khi gọi tay.

## [v0.5] — 2026-12-03

Workflow engine bền của riêng ForgeFlow, trên PostgreSQL: việc nền nhiều bước sống qua worker chết và các lần deploy, không chạy lại bước đã xong. Việc thu thập bằng chứng cho incident giờ chạy trên engine này, và owner / admin xem, điều khiển được từng run.

### Thêm

- **Workflow engine** (`packages/workflow-engine`, Phase 5): workflow là hàm TypeScript gọi `ctx.step` (kết quả mỗi bước lưu ngay; chạy lại thì trả kết quả đã lưu), `ctx.sleep` bền, `ctx.waitForSignal` có thời hạn, `ctx.now` / `ctx.uuid`; retry có backoff, timeout từng bước, deadline cả run; bắt đầu / gửi tín hiệu / huỷ / chạy lại trong transaction của nơi gọi (cùng commit với dữ liệu domain); concurrency key; phiên bản workflow và phát hiện code đổi thứ tự bước (non-determinism); dọn run đã kết thúc sau 30 ngày. Worker nhận run bằng lease có fencing token: worker chết thì worker khác lấy lại và chạy tiếp, worker "zombie" không ghi được gì. Đã kiểm bằng crash harness (1.000 run, worker bị kill ngẫu nhiên: mọi run xong, mỗi bước ghi hoàn tất đúng một lần), chạy trong CI.
- **Thu thập bằng chứng chạy trên engine** (`incident-investigation`): mỗi lần deploy và mỗi truy vấn là một bước (các truy vấn chạy song song, nguồn tạm lỗi / timeout / 5xx được thử lại tối đa 3 lần), thay cho việc nền `investigation.collect` của outbox (việc cũ còn trong hàng đợi khi nâng cấp được chuyển sang engine).
- **Trang Workflow** (owner, admin): danh sách run lọc theo trạng thái; trang run có các bước (lần thử, thời gian, lỗi, kết quả đã che bí mật), tín hiệu, đầu vào / kết quả, diễn biến; nút huỷ, chạy lại run lỗi, gửi tín hiệu, đều ghi nhật ký. Thẻ Bằng chứng của incident có link tới run của nó.
- Service **`workflow-worker`** (cùng image api) với metric Prometheus; **Prometheus và Alertmanager của ForgeFlow** trên server (chỉ mở ở loopback) gửi email tới `OPS_ALERT_EMAILS` khi worker không trả lời, hàng đợi chờ lâu, nhiều run đổi worker, run lỗi tăng hay có non-determinism. Mỗi run lỗi cũng được gửi email báo lỗi như các việc nền khác. Log của run có `run_id`, `step_key`; trace có span cho run và từng bước, nối vào trace đã bắt đầu nó.
- `guides/workflows.md`; benchmark `npm run bench -w @forgeflow/workflow-engine`. Smoke test của CI khởi động cả `workflow-worker` từ image trước khi đẩy lên registry.
- `apps/api/http/`: file REST Client cho mọi endpoint của api (thêm GitHub / integration, deployment, cảnh báo, incident, telemetry, workflow bên cạnh auth, organization, project), có ghi chú quyền, mã trả về và lỗi của từng request.

### Thay đổi

- Thanh điều hướng của một organization nằm ở hàng riêng dưới tên org và tài khoản, ở mọi độ rộng màn hình. Trước đây trên desktop mười mục không vừa một hàng: chữ bị gãy dòng và nút Đăng xuất tràn ra ngoài.

### Sửa

- Thêm nguồn alert hay nguồn dữ liệu telemetry (hoặc đổi tên nguồn dữ liệu) trùng tên một integration khác của org, không phân biệt hoa thường: trả 409 `NAME_TAKEN` ("Tên này đã được dùng."), thay vì 500 kèm một email báo lỗi gửi người vận hành.
- Huỷ run thu thập bằng chứng trước khi nó bắt đầu (vd. trong 30 giây chờ của incident mở từ alert) làm lần thu thập kẹt "đang chờ" mãi, và "Thu thập lại" bị từ chối. Giờ lần thu thập chuyển "thất bại" ("Gathering the evidence was cancelled.") và thu thập lại được.
- Trang một run đã huỷ ghi lý do huỷ (`cancelled: <lý do>`), không chỉ `cancelled`.
- `npm run dev` khởi động cả `workflow-worker`; trước đây run thu thập bằng chứng ở máy dev nằm mãi ở "chờ chạy".

### Cần làm khi nâng cấp server

- Không cần đổi `.env` (tuỳ chọn: `WORKFLOW_CONCURRENCY`, `WORKFLOW_RETENTION_DAYS`). Email cảnh báo đi tới `OPS_ALERT_EMAILS` qua `SMTP_URL` sẵn có.
- Ba service mới chạy cùng lần deploy: `workflow-worker`, `prometheus` (tối đa 384 MB RAM, dữ liệu 15 ngày / 1 GB), `alertmanager` (tối đa 128 MB). `deploy.sh` mới tạo cấu hình Alertmanager và kiểm tra cấu hình Prometheus trước khi chuyển phiên bản.
- Migration 0027, 0028 (schema `wf`, hàm SQL của engine) tự chạy khi deploy.

## [v0.4] — 2026-12-02

Bằng chứng cho incident: khi incident mở, ForgeFlow tự lấy metric, log, trace quanh lúc nó bắt đầu từ Prometheus, Loki, Tempo của người dùng, cùng các lần deploy, và hiện trên một trang. Gọi tới nguồn dữ liệu được chặn SSRF. ForgeFlow tự vận hành tốt hơn: email báo lỗi, uptime từ bên ngoài, log giữ qua deploy, trace của chính nó trong Jaeger.

### Thêm

- **Bằng chứng cho incident** (Phase 4): nguồn dữ liệu Prometheus, Loki, Tempo của organization (trang Tích hợp; xác thực Basic hoặc Bearer, mật khẩu / token mã hoá như secret, kiểm tra kết nối); mỗi project tối đa 10 truy vấn PromQL / LogQL / TraceQL với placeholder lấy từ incident (`{{label.service}}`…, escape trong chuỗi). Khi incident mở (và khi bấm **Thu thập lại**), worker chạy các truy vấn trên khoảng 30 phút trước tới 30 phút sau lúc incident bắt đầu (`investigation.collect`) và lưu kết quả có giới hạn: 5 series × 240 điểm, 100 dòng log đã che bí mật, 20 trace (3 trace kèm span), cùng các lần deploy quanh đó. Trang incident có thẻ **Bằng chứng**: biểu đồ metric đánh dấu lúc bắt đầu và các lần deploy, log, trace dạng thác span. Một nguồn lỗi chỉ thành bằng chứng "Lỗi", không ảnh hưởng incident.
- **Chặn SSRF khi gọi nguồn dữ liệu**: chỉ kết nối tới địa chỉ công khai (kiểm tra IP literal trước khi gọi và mọi địa chỉ DNS trả về ngay lúc kết nối, chống DNS rebinding), không theo chuyển hướng, không qua proxy, giới hạn 10 giây và 4 MB mỗi request, circuit breaker mỗi nguồn (3 lỗi liên tiếp → nghỉ 2 phút).
- Trace của webhook GitHub và alert nối tiếp sang việc nền của worker (context lưu cùng sự kiện outbox).
- `guides/telemetry.md`. `examples/demo-app`: trace (Tempo) và log (Loki) qua OTLP, mỗi log mang `trace_id`; stack demo thêm Loki 3.7 và Tempo 2.10, mở API đọc của Prometheus / Loki / Tempo ở `prometheus.demo.<host>`, `loki.demo.<host>`, `tempo.demo.<host>` sau basic auth.
- **Email báo lỗi cho người vận hành** (`OPS_ALERT_EMAILS`): một request kết thúc bằng lỗi 500 không lường trước, một việc nền bị bỏ (dead), vòng lặp worker lỗi (DB không với tới) hay process crash đều gửi email kèm route / job, `requestId`, phiên bản, stack trace và lệnh xem log. Gửi thẳng qua SMTP (không qua DB); cùng một lỗi chỉ gửi lần đầu, sau đó tối đa 1 email mỗi giờ kèm số lần lặp; tối đa 20 email mỗi giờ. Lỗi 4xx và 5xx trả có chủ đích (503 khi SMTP lỗi…) không gửi.
- **Kiểm tra uptime từ bên ngoài** (`.github/workflows/uptime.yml`): mỗi 15 phút gọi các URL trong `UPTIME_URLS`, thử 3 lần; lỗi thì run fail (GitHub gửi email) và gửi email qua SMTP nếu có các secret `ALERT_*`.
- **Trace** (OpenTelemetry) của api và worker, xem trong Jaeger trên server (chỉ mở ở loopback, xem qua SSH tunnel; giữ 20.000 trace gần nhất trong bộ nhớ): request HTTP (trừ health check và live stream), handler, truy vấn PostgreSQL và lời gọi ra ngoài (GitHub) trong request / việc nền; mỗi việc nền là một span, nối vào trace của request đã tạo ra nó. Dòng log trong một span có `trace_id`, email báo lỗi cũng vậy. Tắt bằng `OTEL_EXPORTER_OTLP_ENDPOINT=` rỗng.
- **Log của server giữ qua các lần deploy**: api, worker, web, Caddy, PostgreSQL ghi vào journal của server (tối đa 2 GB, 30 ngày); lệnh `forgeflow-logs <requestId>`, `forgeflow-logs --errors`, `forgeflow-logs --follow`. Caddy ghi access log JSON, che `code` / `state` / `token` trong query.

### Sửa

- Image api thiếu các gói npm nằm riêng trong `apps/api/node_modules` (`undici` 8): bản `bbb74a4` không khởi động được trên server; image giờ chép cả thư mục đó.
- Subdomain telemetry của demo chỉ nhận GET / HEAD tới API đọc; response lỗi (401, 404) không còn header `Server`.

### Cần làm khi nâng cấp server

- `.env`: thêm `OPS_ALERT_EMAILS` (địa chỉ nhận email báo lỗi). Service mới `jaeger` (khoảng 50–200 MB RAM) chạy cùng lần deploy.
- Chạy lại `infra/production/scripts/bootstrap.sh` (hoặc làm tay hai phần): cấu hình journald `/etc/systemd/journald.conf.d/forgeflow.conf`, lệnh `/usr/local/bin/forgeflow-logs`. Lần deploy đầu sau đó tạo lại mọi container (đổi log driver), kể cả PostgreSQL (khởi động lại vài giây).
- GitHub: biến `UPTIME_URLS`; secret `ALERT_SMTP_URL`, `ALERT_MAIL_FROM`, `ALERT_MAIL_TO` (tuỳ chọn).
- Migration 0025, 0026 (bảng truy vấn mẫu, lần thu thập, bằng chứng; RLS; hàm ghi webhook nhận thêm trace context, lời gọi kiểu cũ vẫn chạy trong lúc deploy) tự chạy khi deploy. Node của image api cần ≥ 22.19.
- Demo-app: cài lại `/usr/local/bin/forgeflow-demo-deploy` từ `deploy/demo-deploy.sh` mới (chạy lại `deploy/bootstrap.sh`, hoặc chép riêng script), rồi deploy lại: lần đầu nó tạo `TELEMETRY_USER` / `TELEMETRY_PASSWORD` trong `/opt/forgeflow-demo/.env` (dùng cho nguồn dữ liệu trong ForgeFlow), chạy Loki và Tempo (thêm khoảng 300–500 MB RAM) và cài `/opt/caddy-sites/demo-telemetry.caddy`.

## [v0.3] — 2026-11-30

Alert, incident và thông báo: Prometheus / Alertmanager (hoặc nguồn bất kỳ qua webhook) gửi alert vào ForgeFlow, alert được gắn vào project theo label và mở incident không trùng, có deployment gần nhất trong timeline; đúng người nhận email; mọi trang incident cập nhật trực tiếp. VPS từ nay là môi trường production của ForgeFlow, và demo-app chạy thật trên đó.

### Thêm

- **Nguồn alert**: integration loại Alertmanager hoặc webhook chung, mỗi nguồn một token bearer (hiện một lần, đổi được). `POST /api/v1/webhooks/alertmanager/:id` nhận payload webhook của Alertmanager, `POST /api/v1/webhooks/alerts/:id` nhận định dạng JSON đơn giản; token sai, thiếu hay nguồn lạ đều trả cùng `401`; gửi lại cùng thông báo chỉ tính một lần; xử lý trong worker (`alerts.received`).
- **Quy tắc gắn alert** theo label vào project (environment theo quy tắc hoặc theo label `environment` / `env` / `namespace`); alert không khớp quy tắc nằm trong danh sách "Alert chưa gắn" và không mở incident.
- **Incident**: một incident đang mở cho mỗi project, environment và tên alert (alert storm vào cùng một incident); mở tay được; open → investigating → mitigating → resolved với khoá lạc quan theo `version`; nhận xử lý, gán người, ghi chú; timeline gồm alert, deploy trong 60 phút trước đó, thay đổi; không tự resolve: khi mọi alert đã hết chỉ gợi ý, resolve lúc alert còn bắn cần xác nhận.
- **Email thông báo** theo quy tắc (phạm vi project / environment, mức độ tối thiểu, người nhận là thành viên) khi incident mở và khi đã xử lý; gửi qua outbox có thử lại; tối đa 10 email mỗi người trong 10 phút, vượt thì ghi là không gửi.
- **Cập nhật trực tiếp**: `GET /api/v1/organizations/:orgId/stream` (Server-Sent Events, header Bearer); trang Incident, chi tiết incident và Tổng quan tự cập nhật.
- Web: trang **Incident**, chi tiết incident, trang **Cảnh báo** (nguồn alert kèm đoạn cấu hình Alertmanager để chép, quy tắc gắn alert, email thông báo, alert chưa gắn); thẻ incident đang mở ở Tổng quan.
- `guides/alerts.md`. `examples/demo-app`: metrics OpenTelemetry cho Prometheus, đổi lỗi giả lập lúc chạy (`PUT /admin/fault`), stack Prometheus + Alertmanager và deploy thật lên server qua SSH (`deploy/`).
- Server: Caddy nạp thêm site file của app khác trên server (`/opt/caddy-sites/*.caddy`) và được reload sau mỗi lần deploy.

### Thay đổi

- VPS là môi trường chính (production) của ForgeFlow, không còn gọi là staging: `infra/staging` → `infra/production`, workflow `deploy-production.yml`, GitHub environment `production`, biến `PRODUCTION_DEPLOY` / `PRODUCTION_URL`. Vẫn deploy khi push `main`. Lệnh deploy trên server tìm script ở cả đường dẫn cũ, nên rollback về bản trước vẫn chạy.
- demo-app chạy một môi trường `production` trên server (`https://demo.<host>`), không còn bản staging riêng.

### Sửa

- Danh sách deployment, nhật ký hoạt động và webhook gần đây đọc theo index thay vì sắp xếp mọi dòng: thứ tự của index (Drizzle mặc định `NULLS LAST`) không khớp `ORDER BY … DESC`. Với 200.000 deployment trong một project, một trang từ 25 ms còn 0,1 ms. Migration 0022 tạo lại 3 index.
- Trang web gửi kèm `Content-Security-Policy` có nonce: script chỉ chạy khi mang nonce của request, chặn script bị chèn vào trang. Mọi trang được render theo request.
- Api không còn header `X-Powered-By: Express`.
- Body không phải JSON được trả lời đúng envelope lỗi (có `requestId`, không lộ câu báo của parser); body quá 2 MB trả `413 PAYLOAD_TOO_LARGE` thay vì mã `INTERNAL_ERROR`.

### Cần làm khi nâng cấp server

- GitHub: environment `production` (chỉ nhánh `main`) với secret `DEPLOY_SSH_KEY`, `DEPLOY_SSH_KNOWN_HOSTS` và biến `DEPLOY_SSH_HOST`, `PRODUCTION_URL`; biến repo `PRODUCTION_DEPLOY=true`. Environment `staging` và `STAGING_DEPLOY` không còn dùng.
- Server: trước lần deploy đầu tiên sau khi đổi `infra/staging` → `infra/production`, cài lại `/usr/local/bin/forgeflow-deploy`, `/usr/local/bin/forgeflow-compose` và `/etc/cron.d/forgeflow-backup` theo `infra/production/scripts/bootstrap.sh` (chạy lại script, hoặc chép 3 phần đó).
- Migration 0023, 0024 (bảng alert, incident, quy tắc, email; RLS) tự chạy khi deploy.

## [v0.2] — 2026-11-27

GitHub App và theo dõi deployment: mỗi project có một dòng thời gian deploy và lần chạy CI, lấy từ GitHub hoặc do pipeline bất kỳ báo lên qua API.

### Thêm

- **Integration và secret mã hoá envelope**: kết nối của org tới hệ thống ngoài; mỗi phiên bản secret được mã hoá AES-256-GCM bằng khoá dữ liệu riêng, khoá chính có phiên bản (`SECRET_ENCRYPTION_KEYS`, xoay bằng `npm run secrets:rewrap`). API không bao giờ trả secret.
- **GitHub App** (chỉ đọc Deployments, Actions, Metadata): kết nối từ trang Tích hợp, ForgeFlow kiểm tra bản cài đặt đúng là của người bấm; mỗi bản cài đặt thuộc một org; gỡ / tạm ngưng App trên GitHub thì integration tự tắt. Gắn repository vào project, lịch sử gần đây được lấy về ngay.
- `npm run github:app`: tạo GitHub App bằng một cú bấm (App Manifest flow) và ghi 6 biến `GITHUB_APP_*` vào `.env` local hoặc của server qua SSH.
- **Webhook GitHub** (`POST /api/v1/webhooks/github`): kiểm chữ ký HMAC trên đúng byte nhận được, khử trùng theo `X-GitHub-Delivery`, trả `202` ngay.
- **Worker và transactional outbox**: việc nền được ghi cùng transaction với thay đổi sinh ra nó; worker nhận việc bằng `SKIP LOCKED` với lease gia hạn và fencing token, thử lại có backoff, dừng thử sau 8 lần; owner / admin xem và chạy lại việc lỗi. Mỗi 10 phút worker đối chiếu với GitHub để bù webhook bị lỡ.
- **Deployment**: `deployment`, `deployment_status`, `workflow_run` của GitHub thành deployment và lần chạy CI của project; ghi idempotent, trạng thái cũ đến muộn không ghi đè trạng thái mới; environment chưa có thì tự thêm. Trang Deployment lọc theo environment, loại, trạng thái.
- **Report API** cho pipeline không dùng GitHub Deployments: API token theo project (chỉ lưu hash, hiện một lần, có hạn, thu hồi được), `POST /api/v1/deployments` bắt buộc `Idempotency-Key`, `PATCH` để báo kết quả; `tools/report-deployment.sh` (sh + curl) và action `.github/actions/report-deployment`.
- Hướng dẫn người dùng trong `guides/`; mẫu repo demo trong `examples/demo-app`.
- Staging chạy thêm service `worker`.

### Thay đổi

- Log không còn ghi giá trị `code`, `state`, token trong query string (callback OAuth của đăng nhập GitHub và của luồng cài App).
- `deploy.sh` chạy được khi gọi tay qua `runuser` từ thư mục của root.
- README chỉ còn ở máy người bảo trì cho tới bản MVP.

### Cần làm khi nâng cấp server

- Thêm `SECRET_ENCRYPTION_KEYS` vào `.env` trước khi deploy (thiếu thì deploy dừng), và sao lưu nó tách khỏi bản dump DB.
- Tuỳ chọn: `npm run github:app -- --origin https://<host> --ssh root@<server> --deploy` để bật GitHub App.

## [v0.1] — 2026-11-27

Tài khoản và multi-tenant: người dùng đăng ký, tạo organization, mời đồng đội, phân quyền và tạo project; dữ liệu giữa các organization được cách ly ở cả tầng app lẫn PostgreSQL.

### Thêm

- **Xác thực JWT**: access token 15 phút (Bearer); refresh token xoay vòng trong cookie `HttpOnly` + `SameSite=Strict` (production: `Secure`, tên `__Secure-`), chỉ lưu hash; dùng lại token cũ thì thu hồi cả chuỗi đăng nhập. Chống CSRF bằng kiểm tra `Origin`.
- Đăng ký và đăng nhập bằng email + mật khẩu (argon2id); xác minh email; quên / đặt lại / đổi mật khẩu. Link trong email dùng một lần, có hạn, token nằm sau `#` và DB chỉ lưu hash.
- Đăng nhập bằng GitHub (OAuth + PKCE), liên kết tài khoản theo email đã xác minh.
- Danh sách thiết bị đăng nhập: đăng xuất từng thiết bị hoặc mọi thiết bị khác.
- Rate limit cho các endpoint auth (bộ đếm trong PostgreSQL) và khoá tạm khi đăng nhập sai nhiều lần; `TRUST_PROXY` cho reverse proxy.
- Email giao dịch qua SMTP; Mailpit giữ mọi email ở môi trường local.
- **Organization** với 4 vai trò (owner, admin, member, viewer): mời qua email (7 ngày, dùng một lần, phải đăng nhập đúng email được mời), đổi vai trò, xoá thành viên, rời org; org luôn còn ít nhất một owner. Ma trận quyền dùng chung cho api và web (`@forgeflow/contracts`).
- **Cách ly tenant bằng PostgreSQL Row-Level Security**: api kết nối bằng role `forgeflow_app` (không owner, không `BYPASSRLS`, api từ chối khởi động nếu sai); mọi bảng tenant bật `ENABLE` + `FORCE`; luồng chưa biết org (link mời) đi qua một hàm `SECURITY DEFINER` hẹp. Thành viên org khác nhận `404` ở mọi route.
- **Project và environment**: project mới có sẵn `development`, `staging`, `production` (production được bảo vệ); thêm, đổi tên, bật / tắt bảo vệ environment. Tên không trùng (không phân biệt hoa thường); composite FK không cho environment trỏ sang project của org khác.
- **Nhật ký hoạt động**: mọi thao tác nhạy cảm trong org được ghi cùng transaction với chính thao tác đó (người làm, đối tượng, chi tiết, IP, request id); bảng chỉ thêm, api không sửa / xoá được. API đọc có phân trang và trang xem cho owner / admin.
- **Giao diện web tiếng Việt** (Tailwind CSS v4, shadcn/ui): đăng ký, đăng nhập, xác minh email, đặt lại mật khẩu, tài khoản và thiết bị, chuyển organization, thành viên và lời mời, cài đặt org, project và environment, nhật ký hoạt động. Nút chỉ hiện theo quyền; api vẫn kiểm tra mọi request.
- File REST Client trong `apps/api/http/` để thử API bằng tay.
- **Staging trên một VPS** (`infra/staging/`): Docker Compose với Caddy (HTTPS tự động); CI đẩy image lên GHCR và deploy qua SSH bằng một lệnh bị khoá (forced command), kiểm tra `/api/v1/health` báo đúng phiên bản; script chuẩn bị server (tường lửa, SSH chỉ bằng key, Docker), backup DB hằng ngày, rollback bằng workflow.

### Thay đổi

- Api tổ chức theo NestJS MVC: mỗi module chỉ có controller / service / module; guard, decorator, type, hằng số nằm trong `src/common/`.
- **Cấu hình DB**: `DATABASE_URL` giờ là role `forgeflow_app`; migrate / reset / seed dùng biến mới `MIGRATION_DATABASE_URL` (owner). Với `.env` local cũ: chép hai dòng này từ `.env.example`, rồi chạy `npm run db:app-role` (`npm run dev` tự chạy).
- CI chạy cả trên nhánh `dev` (chỉ lint, build, test); build image cho `main` và pull request, deploy staging chỉ từ `main`.
- Biến môi trường để trống (`KEY=`) được coi như chưa đặt.

## [v0.0] — 2026-11-25

Walking skeleton: nền móng chạy được ở local và trên CI. Chưa có tính năng nghiệp vụ.

### Thêm

- Monorepo npm workspaces: ESM, TypeScript 6 với project references.
- `apps/api` (NestJS 12): prefix `/api/v1`, response `{ data }` và lỗi `{ error: { code, message, requestId } }`, header `X-Request-Id`, log pino có che header nhạy cảm, `ZodValidationPipe`.
- `GET /api/v1/health` (liveness) và `GET /api/v1/ready` (kiểm tra DB, trả 503 khi DB không với tới).
- `apps/web` (Next.js 16): trang trạng thái hệ thống, tự làm mới mỗi 10 giây.
- `packages/config` (nạp `.env`, validate biến môi trường bằng zod), `packages/contracts` (schema dùng chung), `packages/database` (Drizzle, migration, script migrate / reset / seed).
- PostgreSQL có pgvector qua Docker Compose; `npm run dev` bật toàn bộ môi trường bằng một lệnh.
- ESLint, Prettier, Jest ở chế độ ESM (`@swc/jest`); test nằm trong thư mục `test/` của từng package.
- Dockerfile multi-stage cho api và web; CI trên GitHub Actions (lint, typecheck, test, migration, build image).

[v0.6]: https://github.com/angelmidnighttt/forgeflow/compare/v0.5...v0.6
[v0.5]: https://github.com/angelmidnighttt/forgeflow/compare/v0.4...v0.5
[v0.4]: https://github.com/angelmidnighttt/forgeflow/compare/v0.3...v0.4
[v0.3]: https://github.com/angelmidnighttt/forgeflow/compare/v0.2...v0.3
[v0.2]: https://github.com/angelmidnighttt/forgeflow/compare/v0.1...v0.2
[v0.1]: https://github.com/angelmidnighttt/forgeflow/compare/v0.0...v0.1
[v0.0]: https://github.com/angelmidnighttt/forgeflow/tree/v0.0
