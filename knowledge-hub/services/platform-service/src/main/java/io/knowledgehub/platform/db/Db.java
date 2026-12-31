package io.knowledgehub.platform.db;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * 轻量 JDBC 访问层：面向 MySQL 8 真实业务表，无 ORM 降级替身。
 * 提供租户隔离查询助手与游标分页助手，全部使用参数化 PreparedStatement。
 */
@Component
public class Db {
    @Value("${kh.mysql.jdbc:${spring.datasource.url:jdbc:mysql://127.0.0.1:3306/knowledge_hub?useSSL=false&allowPublicKeyRetrieval=true&serverTimezone=UTC}}")
    private String jdbcUrl;
    @Value("${kh.mysql.user:${spring.datasource.username:root}}")
    private String user;
    @Value("${kh.mysql.password:${spring.datasource.password:kh_root_pwd}}")
    private String password;

    public Connection open() throws SQLException {
        return DriverManager.getConnection(jdbcUrl, user, password);
    }

    public List<Map<String, Object>> query(String sql, Object... args) throws SQLException {
        try (Connection c = open(); PreparedStatement ps = c.prepareStatement(sql)) {
            bind(ps, args);
            try (ResultSet rs = ps.executeQuery()) {
                return rows(rs);
            }
        }
    }

    public Map<String, Object> one(String sql, Object... args) throws SQLException {
        List<Map<String, Object>> rs = query(sql, args);
        return rs.isEmpty() ? null : rs.get(0);
    }

    public int update(String sql, Object... args) throws SQLException {
        try (Connection c = open(); PreparedStatement ps = c.prepareStatement(sql)) {
            bind(ps, args);
            return ps.executeUpdate();
        }
    }

    /**
     * 租户隔离查询：SQL 中统一使用标记 {tenant} 代表 tenant_id=?，
     * 调用方无需手工串联 tenantId 参数，避免漏掉隔离条件。
     */
    public List<Map<String, Object>> tenantQuery(String tenantId, String sql, Object... args) throws SQLException {
        return query(scopedSql(sql), prepend(tenantId, args));
    }

    public Map<String, Object> tenantOne(String tenantId, String sql, Object... args) throws SQLException {
        List<Map<String, Object>> rs = tenantQuery(tenantId, sql, args);
        return rs.isEmpty() ? null : rs.get(0);
    }

    public int tenantUpdate(String tenantId, String sql, Object... args) throws SQLException {
        return update(scopedSql(sql), prepend(tenantId, args));
    }

    /** 游标分页查询：sql 必须包含 ORDER BY，调用方追加 LIMIT ? 并使用 limit+1 条结果。 */
    public List<Map<String, Object>> queryPage(String sql, int limit, Object... args) throws SQLException {
        return query(sql + " LIMIT ?", append(args, limit + 1));
    }

    public List<Map<String, Object>> tenantPage(String tenantId, String sql, int limit, Object... args) throws SQLException {
        return queryPage(scopedSql(sql), limit, prepend(tenantId, args));
    }

    private static String scopedSql(String sql) {
        if (!sql.contains("{tenant}")) {
            throw new IllegalArgumentException("租户隔离查询必须包含 {tenant} 占位符");
        }
        return sql.replace("{tenant}", "tenant_id = ?");
    }

    private static Object[] prepend(Object first, Object[] rest) {
        Object[] out = new Object[rest.length + 1];
        out[0] = first;
        System.arraycopy(rest, 0, out, 1, rest.length);
        return out;
    }

    private static Object[] append(Object[] args, Object last) {
        Object[] out = new Object[args.length + 1];
        System.arraycopy(args, 0, out, 0, args.length);
        out[args.length] = last;
        return out;
    }

    @FunctionalInterface
    public interface TxWork {
        Integer run(Connection c) throws SQLException;
    }

    public int tx(TxWork work) throws SQLException {
        try (Connection c = open()) {
            boolean old = c.getAutoCommit();
            c.setAutoCommit(false);
            try {
                int result = work.run(c);
                c.commit();
                return result;
            } catch (SQLException e) {
                c.rollback();
                throw e;
            } finally {
                c.setAutoCommit(old);
            }
        }
    }

    private void bind(PreparedStatement ps, Object[] args) throws SQLException {
        for (int i = 0; i < args.length; i++) {
            Object v = args[i];
            if (v instanceof Map || v instanceof List) {
                v = io.knowledgehub.platform.web.Json.write(v);
            }
            ps.setObject(i + 1, v);
        }
    }

    private List<Map<String, Object>> rows(ResultSet rs) throws SQLException {
        ResultSetMetaData md = rs.getMetaData();
        List<Map<String, Object>> out = new ArrayList<>();
        while (rs.next()) {
            Map<String, Object> row = new LinkedHashMap<>();
            for (int i = 1; i <= md.getColumnCount(); i++) {
                Object v = rs.getObject(i);
                if (v instanceof java.sql.Timestamp ts) v = ts.toInstant().toString();
                else if (v instanceof java.sql.Date d) v = d.toString();
                else if (v instanceof java.sql.Blob blob) v = "[blob]";
                row.put(md.getColumnLabel(i), v);
            }
            out.add(row);
        }
        return out;
    }
}
