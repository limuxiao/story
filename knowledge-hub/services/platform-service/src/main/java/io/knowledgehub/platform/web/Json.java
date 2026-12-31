package io.knowledgehub.platform.web;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;

/** 统一 JSON 序列化与宽松类型转换工具。 */
public final class Json {
    private static final ObjectMapper M = new ObjectMapper();
    private Json() {}

    public static String write(Object v) {
        try {
            return M.writeValueAsString(v);
        } catch (JsonProcessingException e) {
            throw new IllegalArgumentException("JSON 序列化失败", e);
        }
    }

    @SuppressWarnings("unchecked")
    public static Map<String, Object> readMap(String s) {
        try {
            if (s == null || s.isBlank() || "null".equals(s)) return new java.util.LinkedHashMap<>();
            return M.readValue(s, Map.class);
        } catch (JsonProcessingException e) {
            throw new IllegalArgumentException("JSON 解析失败", e);
        }
    }

    @SuppressWarnings("unchecked")
    public static Map<String, Object> map(Object v) {
        if (v instanceof Map<?, ?> m) return (Map<String, Object>) m;
        if (v instanceof String s) return readMap(s);
        return new java.util.LinkedHashMap<>();
    }

    @SuppressWarnings("unchecked")
    public static List<Object> readList(String s) {
        try {
            if (s == null || s.isBlank() || "null".equals(s)) return List.of();
            return M.readValue(s, List.class);
        } catch (JsonProcessingException e) {
            throw new IllegalArgumentException("JSON 解析失败", e);
        }
    }

    public static List<Object> list(Object v) {
        if (v instanceof List<?> l) return new ArrayList<>(l);
        if (v instanceof String s) return readList(s);
        return List.of();
    }

    public static List<String> strList(Object v) {
        List<String> out = new ArrayList<>();
        for (Object o : list(v)) if (o != null) out.add(String.valueOf(o));
        return out;
    }

    public static String str(Object v) {
        return v == null ? "" : String.valueOf(v);
    }

    public static String firstStr(Map<?, ?> m, String... keys) {
        for (String k : keys) {
            Object v = m.get(k);
            if (v != null && !String.valueOf(v).isBlank() && !"null".equals(String.valueOf(v))) {
                return String.valueOf(v);
            }
        }
        return null;
    }

    public static int intVal(Object v, int def) {
        if (v == null) return def;
        try { return Integer.parseInt(String.valueOf(v)); } catch (NumberFormatException e) { return def; }
    }

    public static double doubleVal(Object v, double def) {
        if (v == null) return def;
        try { return Double.parseDouble(String.valueOf(v)); } catch (NumberFormatException e) { return def; }
    }

    public static boolean bool(Object v) {
        return Boolean.TRUE.equals(v) || "1".equals(String.valueOf(v)) || "true".equalsIgnoreCase(String.valueOf(v));
    }

    /** 截断过长字符串，防止审计/日志字段溢出。 */
    public static String truncate(String s, int max) {
        if (s == null) return "";
        return s.length() <= max ? s : s.substring(0, max) + "...";
    }
}
