# Alert và incident

ForgeFlow nhận alert từ Prometheus/Alertmanager (hoặc bất kỳ nguồn nào gửi được webhook), gắn alert vào đúng project theo label, rồi mở **incident**: mỗi project, environment và tên alert có tối đa một incident đang mở. Incident có timeline (alert, các deploy ngay trước đó, ai làm gì), được gửi email cho đúng người và cập nhật trực tiếp trên web.

Mọi thứ cấu hình ở trang **Cảnh báo** của organization (owner hoặc admin); trang **Incident** cho mọi thành viên.

## 1. Kết nối nguồn alert

**Cảnh báo → Nguồn alert → Thêm nguồn**, chọn loại:

- **Alertmanager**: nhận đúng payload webhook của Alertmanager.
- **Webhook chung**: định dạng JSON đơn giản cho nguồn khác (Grafana alerting, script, cron…).

ForgeFlow trả về **URL webhook** và **token**. Token chỉ hiện **một lần**: chép ngay. Lộ token thì bấm **Đổi token**; token cũ hết hiệu lực ngay lập tức.

### Alertmanager

Trang hiện sẵn đoạn cấu hình. Thêm receiver vào `alertmanager.yml`:

```yaml
route:
  receiver: forgeflow
  group_by: [alertname, service, environment]
receivers:
  - name: forgeflow
    webhook_configs:
      - url: https://forgeflow.example.com/api/v1/webhooks/alertmanager/<id>
        send_resolved: true
        http_config:
          authorization:
            type: Bearer
            credentials_file: /etc/alertmanager/secrets/forgeflow-token
```

- `send_resolved: true` để ForgeFlow biết khi alert hết.
- Đặt token trong file (`credentials_file`) thay vì viết thẳng vào cấu hình; URL cũng đọc được từ file (`url_file`, đã kiểm tra với Alertmanager 0.28).
- Gửi lại cùng một thông báo (Alertmanager thử lại) chỉ được tính một lần.

### Webhook chung

```sh
curl -X POST 'https://forgeflow.example.com/api/v1/webhooks/alerts/<id>' \
  -H "Authorization: Bearer $FORGEFLOW_ALERT_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"alerts":[{"name":"DiskFull","severity":"high","labels":{"service":"api","environment":"production"},"summary":"Disk 95% full"}]}'
```

| Trường                   | Bắt buộc | Ý nghĩa                                                                                       |
| ------------------------ | -------- | --------------------------------------------------------------------------------------------- |
| `name`                   | có       | Tên alert (như `alertname` của Prometheus)                                                    |
| `status`                 |          | `firing` (mặc định) hoặc `resolved`                                                           |
| `severity`               |          | `critical`, `high`, `medium`, `low`; không có thì đọc label `severity`, rồi mặc định `medium` |
| `labels`                 |          | Dùng để gắn vào project (mục 2)                                                               |
| `summary`, `description` |          | Hiện trên incident; `summary` thành tiêu đề incident                                          |
| `startsAt`, `endsAt`     |          | Thời điểm ISO 8601. Không có `startsAt`: alert nối tiếp lần bắn đang ghi nhận                 |
| `fingerprint`            |          | Id riêng của alert; mặc định tính từ `name` và `labels`                                       |
| `url`                    |          | Link về nguồn (`http(s)`)                                                                     |

Gửi lại cùng alert là "vẫn đang bắn"; gửi `"status":"resolved"` để báo hết. Mỗi lần gửi tối đa 1.000 alert.

Câu trả lời: `202` khi đã nhận (xử lý tiếp chạy nền, thường dưới 1 giây). Token sai, thiếu hoặc nguồn không tồn tại / đã tắt đều trả cùng `401`. Payload sai trả `400` kèm danh sách lỗi.

## 2. Gắn alert vào project

**Cảnh báo → Quy tắc gắn alert**: mỗi quy tắc gồm các label phải khớp (`service=checkout, team=payments`) và project nhận alert.

- Quy tắc được thử **từ trên xuống**; quy tắc đầu tiên có mọi label khớp thì thắng. Dùng mũi tên để đổi thứ tự.
- Environment lấy từ quy tắc, hoặc (khi quy tắc để "Environment theo label") từ label `environment`, `env` hay `namespace` của alert, theo tên environment của project.
- Alert không khớp quy tắc nào **không mở incident**; nó nằm trong **Alert chưa gắn** để bạn thấy và thêm quy tắc. Alert còn bắn được gắn ở lần nguồn gửi kế tiếp.
- Đổi quy tắc chỉ áp dụng cho alert nhận từ lúc đó.

## 3. Incident

- **Mở**: alert đầu tiên của một (project, environment, tên alert) mở incident; alert cùng loại tiếp theo (kể cả một trận alert storm hàng trăm alert) vào chính incident đó. Thành viên cũng mở incident tay được (trang Incident → Mở incident).
- **Mức độ** theo alert nặng nhất; alert nặng hơn đến sau làm incident nặng lên, không bao giờ nhẹ đi tự động.
- **Timeline**: alert mở incident, các deploy vào environment đó trong 60 phút trước khi incident bắt đầu (từ GitHub hoặc report API), alert thêm / hết, đổi trạng thái, người phụ trách, ghi chú.
- **Trạng thái**: Mới mở → Đang điều tra (nhận xử lý, ghi ai nhận) → Đang khắc phục → Đã xử lý. Đã xử lý là trạng thái cuối; alert bắn lại sau đó mở incident mới.
- **Không tự đóng**: khi mọi alert đã hết, timeline chỉ gợi ý. Đánh dấu đã xử lý khi alert vẫn bắn cần xác nhận thêm.
- Hai người sửa cùng lúc: người sửa sau được báo incident vừa thay đổi và trang tải lại.

Owner, admin và member làm việc với incident; viewer chỉ xem. Mọi thay đổi được ghi vào **Nhật ký**.

## 4. Email

**Cảnh báo → Email thông báo**: chọn phạm vi (mọi project hoặc một project), mức độ tối thiểu và người nhận (thành viên của organization). Email được gửi khi incident **mở** và khi **đã xử lý**.

- Mỗi người nhận tối đa 10 email trong 10 phút. Quá mức thì email bị giữ lại; incident vẫn ghi ai đã được báo, ai bị giữ.
- Gửi lỗi thì ForgeFlow thử lại (chờ tăng dần); lý do lỗi hiện ở phần Email thông báo của incident.

## 5. Cập nhật trực tiếp

Trang Incident, chi tiết incident và Tổng quan tự cập nhật khi incident thay đổi (huy hiệu **Trực tiếp**). Mất kết nối thì trang tự nối lại và tải lại dữ liệu.

Cho công cụ khác: `GET /api/v1/organizations/<org>/stream` với `Authorization: Bearer <access token>` trả Server-Sent Events `event: incident` (`{"incidentId":"…","change":"created|updated"}`). Stream kết thúc bằng `event: expired` khi access token hết hạn; mở lại với token mới.
