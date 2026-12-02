# Bằng chứng từ metric, log và trace

Khi một incident mở, ForgeFlow tự thu thập **bằng chứng** quanh lúc nó bắt đầu: các lần deploy, và kết quả các truy vấn bạn đặt sẵn cho project trên Prometheus, Loki và Tempo của bạn. Bằng chứng hiện ở thẻ **Bằng chứng** trong trang incident: biểu đồ metric có đánh dấu lúc incident bắt đầu và các lần deploy, các dòng log mới nhất, các trace khớp kèm span của chúng.

ForgeFlow chỉ **đọc** từ các nguồn này và chỉ lưu trích đoạn có giới hạn; dữ liệu gốc vẫn ở hệ thống của bạn.

## 1. Thêm nguồn dữ liệu

**Tích hợp → Nguồn dữ liệu telemetry → Thêm nguồn** (owner hoặc admin):

| Trường        | Ý nghĩa                                                                                                |
| ------------- | ------------------------------------------------------------------------------------------------------ |
| Loại          | Prometheus (metric, PromQL), Loki (log, LogQL), Tempo (trace, TraceQL)                                 |
| URL           | Địa chỉ gốc của API, có thể kèm đường dẫn (`https://prometheus.example.com`, `https://…/api/prom`)     |
| Xác thực      | Không, Basic (user + mật khẩu) hoặc Bearer token. Mật khẩu / token được mã hoá khi lưu, không hiện lại |
| Link mở trace | Chỉ Tempo, không bắt buộc: URL có `{traceId}` (ví dụ Grafana Explore) để mỗi trace có link "Mở trace"  |

Bấm **Kiểm tra kết nối** sau khi lưu: Prometheus chạy `vector(1)`, Loki đọc danh sách label, Tempo đọc danh sách tag.

### ForgeFlow chỉ kết nối tới địa chỉ công khai

Nguồn dữ liệu phải truy cập được **từ internet**. ForgeFlow từ chối:

- IP riêng, loopback, link-local (gồm `169.254.169.254` của cloud metadata), CGNAT, multicast và các dải dành riêng, cả IPv4 lẫn IPv6 (kể cả IPv4 nằm trong địa chỉ IPv6);
- `localhost`, tên miền nội bộ (`.local`, `.internal`, `.lan`…) và tên máy không có dấu chấm (tên container);
- tên miền công khai nhưng phân giải ra địa chỉ nội bộ: địa chỉ được kiểm tra ở chính lúc kết nối, nên đổi DNS giữa chừng cũng không lách được;
- chuyển hướng (3xx): nhập URL cuối cùng.

Muốn cho ForgeFlow đọc Prometheus / Loki / Tempo trong mạng riêng, hãy đặt chúng sau một reverse proxy công khai có xác thực (Basic hoặc Bearer) và chỉ mở API đọc. `examples/demo-app/deploy/telemetry.caddy.tmpl` là một ví dụ với Caddy.

Mỗi request có giới hạn 10 giây và 4 MB. Một nguồn lỗi 3 lần liên tiếp thì bị bỏ qua 2 phút (không làm chậm các lần thu thập khác); **Kiểm tra kết nối** vẫn luôn chạy.

## 2. Đặt truy vấn cho project

**Project → Truy vấn khi có incident → Thêm truy vấn** (owner hoặc admin). Tối đa 10 truy vấn mỗi project, chạy theo thứ tự trong danh sách. Có sẵn mẫu cho từng loại.

Truy vấn dùng được các placeholder, lấy từ incident:

| Placeholder       | Giá trị                                                 |
| ----------------- | ------------------------------------------------------- |
| `{{project}}`     | Tên project                                             |
| `{{environment}}` | Tên environment của incident                            |
| `{{alertname}}`   | Tên alert đầu tiên của incident                         |
| `{{label.<tên>}}` | Label `<tên>` của alert đầu tiên (`{{label.service}}`…) |

Đặt placeholder **trong dấu nháy kép**: giá trị được escape cho chuỗi trong PromQL / LogQL / TraceQL, nên một label lạ không thể đổi câu truy vấn. Thiếu giá trị (incident mở tay không có alert, alert không có label đó) thì truy vấn **không chạy** và bằng chứng ghi rõ lý do, thay vì chạy một truy vấn rộng hơn ý bạn.

```promql
# Metric (Prometheus): tỉ lệ lỗi; `or vector(0)` cho đường 0 trước khi có lỗi 5xx đầu tiên
(sum(rate(http_requests_total{job="{{label.job}}", status=~"5.."}[5m])) or vector(0))
/ sum(rate(http_requests_total{job="{{label.job}}"}[5m]))
```

```logql
# Log (Loki)
{service_name="{{label.service}}"} | detected_level=~"error|warn"
```

```traceql
# Trace (Tempo)
{ resource.service.name = "{{label.service}}" && status = error }
```

## 3. Bằng chứng của incident

Khi incident mở từ alert, ForgeFlow đợi 30 giây (để telemetry của khoảnh khắc đó kịp tới backend) rồi chạy các truy vấn trên **khoảng thời gian từ 30 phút trước khi incident bắt đầu tới nay, tối đa 30 phút sau**. Incident mở tay được thu thập ngay. Bấm **Thu thập lại** (thành viên trở lên) để chạy lại, ví dụ sau khi thêm truy vấn.

Mỗi truy vấn cho một bằng chứng, có giới hạn:

| Loại       | Giữ lại                                                                                         |
| ---------- | ----------------------------------------------------------------------------------------------- |
| Deployment | Các lần deploy của environment từ 60 phút trước khi incident bắt đầu tới cuối khoảng, tối đa 10 |
| Metric     | 5 series có đỉnh cao nhất, tối đa 240 điểm mỗi series (bước ≥ 15 giây)                          |
| Log        | 100 dòng mới nhất, mỗi dòng tối đa 1.000 ký tự                                                  |
| Trace      | 20 trace khớp; 3 trace đầu kèm tối đa 50 span                                                   |

Trạng thái: **Có dữ liệu**, **Đã cắt bớt** (chạm giới hạn, ghi chú nói cắt gì), **Không có dữ liệu**, **Lỗi** (kèm lý do: nguồn không trả lời, sai mật khẩu, lỗi cú pháp truy vấn…). Một nguồn lỗi không ảnh hưởng các nguồn khác, và không bao giờ ảnh hưởng tới incident.

Trong log, các giá trị trông như bí mật được che thành `[REDACTED]` trước khi lưu: header `Authorization`, token Bearer / Basic, JWT, khoá AWS, token GitHub / Slack / ForgeFlow, mật khẩu trong URL, giá trị của khoá tên `password`, `secret`, `token`, `api_key`…, khối private key.

Bằng chứng đã lưu không bị sửa hay xoá (trừ khi incident bị xoá); xoá nguồn dữ liệu hay truy vấn không làm mất bằng chứng cũ.

## API

| Method và đường dẫn                                                            | Quyền                 |
| ------------------------------------------------------------------------------ | --------------------- |
| `GET /api/v1/organizations/:orgId/telemetry/datasources`                       | `integrations.read`   |
| `POST`, `PATCH /:id`, `DELETE /:id`, `POST /:id/test` cùng đường dẫn           | `integrations.manage` |
| `GET /api/v1/organizations/:orgId/projects/:projectId/query-templates`         | `projects.read`       |
| `POST`, `PATCH /:templateId`, `DELETE /:templateId` cùng đường dẫn             | `projects.manage`     |
| `GET /api/v1/organizations/:orgId/incidents/:incidentId/investigations/latest` | `incidents.read`      |
| `POST /api/v1/organizations/:orgId/incidents/:incidentId/investigations`       | `incidents.manage`    |

`POST …/investigations` trả `202` (việc thu thập chạy nền; luồng `stream` báo khi xong) hoặc `409 CONFLICT` khi một lần thu thập đang chạy. Kiểm tra kết nối và thu thập lại bị giới hạn 30 lần mỗi 10 phút mỗi người.
