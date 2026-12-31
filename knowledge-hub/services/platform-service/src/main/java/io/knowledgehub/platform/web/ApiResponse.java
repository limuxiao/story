package io.knowledgehub.platform.web;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;

/** 统一错误体与游标分页响应（对齐 v1.0 8.1）。 */
public final class ApiResponse {
    private ApiResponse() {}

    public static ResponseEntity<?> error(String code, String message, String traceId, HttpStatus status) {
        return error(code, message, traceId, status, Map.of());
    }

    public static ResponseEntity<?> error(String code, String message, String traceId,
                                          HttpStatus status, Map<String, Object> details) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("code", code);
        body.put("message", message == null ? code : message);
        body.put("traceId", traceId == null ? "" : traceId);
        body.put("details", details == null ? Map.of() : details);
        return ResponseEntity.status(status).body(body);
    }

    /** 游标分页：传入 limit+1 条查询结果，返回 items 与 nextCursor（无下一页为 null）。 */
    public static Map<String, Object> page(List<Map<String, Object>> rows, String cursorField, int limit) {
        List<Map<String, Object>> items = rows == null ? List.of() : rows;
        String nextCursor = null;
        if (items.size() > limit) {
            items = new java.util.ArrayList<>(items.subList(0, limit));
            Object last = items.get(items.size() - 1).get(cursorField);
            if (last != null) nextCursor = encodeCursor(String.valueOf(last));
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("items", items);
        out.put("nextCursor", nextCursor);
        return out;
    }

    public static Map<String, Object> pageOf(List<Map<String, Object>> items) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("items", items == null ? List.of() : items);
        out.put("nextCursor", null);
        return out;
    }

    public static String encodeCursor(String value) {
        return Base64.getUrlEncoder().withoutPadding()
                .encodeToString(value.getBytes(StandardCharsets.UTF_8));
    }

    public static String decodeCursor(String cursor) {
        if (cursor == null || cursor.isBlank()) return null;
        try {
            String v = new String(Base64.getUrlDecoder().decode(cursor), StandardCharsets.UTF_8);
            if (v.isBlank()) throw new IllegalArgumentException("empty cursor");
            return v;
        } catch (Exception e) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "INVALID_CURSOR", "游标格式不合法");
        }
    }

    public static int limit(Integer raw) {
        if (raw == null || raw <= 0) return 20;
        return Math.min(raw, 200);
    }
}
