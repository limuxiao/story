package io.knowledgehub.platform.storage;

import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.TreeMap;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

import io.knowledgehub.platform.web.ApiException;

/**
 * RustFS / S3 兼容对象存储（SigV4 签名）：
 * - presignPut 生成限时预签名 PUT URL；
 * - putObject 直传文件字节；
 * - readObjectText 读取对象文本用于切分预览。
 * 存储不可用时明确报错，绝不使用本地假存储替身。
 */
@Service
public class S3StorageService {
    private static final DateTimeFormatter AMZ = DateTimeFormatter.ofPattern("yyyyMMdd'T'HHmmss'Z'")
            .withZone(ZoneOffset.UTC);
    private static final DateTimeFormatter DATE = DateTimeFormatter.ofPattern("yyyyMMdd").withZone(ZoneOffset.UTC);
    private static final String EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5)).build();

    @Value("${kh.s3.endpoint:http://127.0.0.1:9000}") private String endpoint;
    @Value("${kh.s3.public-endpoint:}") private String publicEndpoint;
    @Value("${kh.s3.bucket:knowledge-hub}") private String bucket;
    @Value("${kh.s3.region:us-east-1}") private String region;
    @Value("${kh.s3.access-key:khminio}") private String accessKey;
    @Value("${kh.s3.secret-key:khminio_pwd}") private String secretKey;
    @Value("${kh.s3.presign-seconds:900}") private int presignSeconds;

    public String objectKey(String tenantId, String kbId, String docId, String docVersion, String fileName) {
        String safe = fileName == null ? "document" : fileName.replaceAll("[^A-Za-z0-9._-]", "_");
        return "tenants/" + tenantId + "/kbs/" + kbId + "/docs/" + docId + "/" + docVersion + "/" + safe;
    }

    public Map<String, Object> presignPut(String objectKey, String contentType) {
        ensureBucket();
        URI base = URI.create((publicEndpoint.isBlank() ? endpoint : publicEndpoint));
        String host = base.getHost() + (base.getPort() > 0 ? ":" + base.getPort() : "");
        String amzDate = AMZ.format(ZonedDateTime.now(ZoneOffset.UTC));
        String dateStamp = DATE.format(ZonedDateTime.now(ZoneOffset.UTC));
        String scope = dateStamp + "/" + region + "/s3/aws4_request";
        String canonicalUri = "/" + bucket + "/" + encodePath(objectKey);
        TreeMap<String, String> q = new TreeMap<>();
        q.put("X-Amz-Algorithm", "AWS4-HMAC-SHA256");
        q.put("X-Amz-Credential", accessKey + "/" + scope);
        q.put("X-Amz-Date", amzDate);
        q.put("X-Amz-Expires", String.valueOf(presignSeconds));
        q.put("X-Amz-SignedHeaders", "host");
        String canonicalQuery = canonicalQuery(q);
        String canonicalRequest = "PUT\n" + canonicalUri + "\n" + canonicalQuery + "\n"
                + "host:" + host + "\n\nhost\nUNSIGNED-PAYLOAD";
        String signature = sign(amzDate, scope, canonicalRequest);
        String url = base.toString().replaceAll("/$", "") + canonicalUri + "?" + canonicalQuery
                + "&X-Amz-Signature=" + signature;
        return Map.of("uploadUrl", url, "objectKey", objectKey, "method", "PUT",
                "expiresIn", presignSeconds, "contentType", contentType == null ? "application/octet-stream" : contentType);
    }

    /** 直传对象到 RustFS/S3；失败抛出 503 STORAGE_UNAVAILABLE。 */
    public void putObject(String objectKey, byte[] payload, String contentType) {
        ensureBucket();
        try {
            URI uri = URI.create(endpoint.replaceAll("/$", "") + "/" + bucket + "/" + encodePath(objectKey));
            String amzDate = AMZ.format(ZonedDateTime.now(ZoneOffset.UTC));
            String dateStamp = DATE.format(ZonedDateTime.now(ZoneOffset.UTC));
            String scope = dateStamp + "/" + region + "/s3/aws4_request";
            String payloadHash = sha256Hex(payload);
            String ct = contentType == null || contentType.isBlank() ? "application/octet-stream" : contentType;
            String host = uri.getHost() + (uri.getPort() > 0 ? ":" + uri.getPort() : "");
            TreeMap<String, String> headers = new TreeMap<>();
            headers.put("content-type", ct);
            headers.put("host", host);
            headers.put("x-amz-content-sha256", payloadHash);
            headers.put("x-amz-date", amzDate);
            String signedHeaders = String.join(";", headers.keySet());
            String canonicalHeaders = headers.entrySet().stream()
                    .map(e -> e.getKey() + ":" + e.getValue() + "\n").reduce("", String::concat);
            String canonicalRequest = "PUT\n" + uri.getRawPath() + "\n\n" + canonicalHeaders + "\n"
                    + signedHeaders + "\n" + payloadHash;
            String auth = "AWS4-HMAC-SHA256 Credential=" + accessKey + "/" + scope
                    + ", SignedHeaders=" + signedHeaders + ", Signature=" + sign(amzDate, scope, canonicalRequest);
            HttpRequest req = HttpRequest.newBuilder(uri).timeout(Duration.ofSeconds(30))
                    .header("Content-Type", ct)
                    .header("x-amz-content-sha256", payloadHash)
                    .header("x-amz-date", amzDate)
                    .header("Authorization", auth)
                    .PUT(HttpRequest.BodyPublishers.ofByteArray(payload)).build();
            HttpResponse<Void> resp = HTTP.send(req, HttpResponse.BodyHandlers.discarding());
            if (resp.statusCode() / 100 != 2) {
                throw new ApiException(HttpStatus.SERVICE_UNAVAILABLE, "STORAGE_UNAVAILABLE",
                        "对象存储写入失败 (HTTP " + resp.statusCode() + ")");
            }
        } catch (ApiException e) {
            throw e;
        } catch (Exception e) {
            throw new ApiException(HttpStatus.SERVICE_UNAVAILABLE, "STORAGE_UNAVAILABLE",
                    "对象存储暂不可用: " + e.getClass().getSimpleName());
        }
    }

    public String readObjectText(String objectKey, int maxBytes) {
        try {
            ensureBucket();
            URI uri = URI.create(endpoint.replaceAll("/$", "") + "/" + bucket + "/" + encodePath(objectKey));
            String amzDate = AMZ.format(ZonedDateTime.now(ZoneOffset.UTC));
            String dateStamp = DATE.format(ZonedDateTime.now(ZoneOffset.UTC));
            String scope = dateStamp + "/" + region + "/s3/aws4_request";
            String host = uri.getHost() + (uri.getPort() > 0 ? ":" + uri.getPort() : "");
            TreeMap<String, String> headers = new TreeMap<>();
            headers.put("host", host);
            headers.put("x-amz-content-sha256", EMPTY_SHA);
            headers.put("x-amz-date", amzDate);
            String signedHeaders = String.join(";", headers.keySet());
            String canonicalHeaders = headers.entrySet().stream()
                    .map(e -> e.getKey() + ":" + e.getValue() + "\n").reduce("", String::concat);
            String canonicalRequest = "GET\n" + uri.getRawPath() + "\n\n" + canonicalHeaders + "\n"
                    + signedHeaders + "\n" + EMPTY_SHA;
            String auth = "AWS4-HMAC-SHA256 Credential=" + accessKey + "/" + scope
                    + ", SignedHeaders=" + signedHeaders + ", Signature=" + sign(amzDate, scope, canonicalRequest);
            HttpRequest req = HttpRequest.newBuilder(uri).timeout(Duration.ofSeconds(15))
                    .header("x-amz-content-sha256", EMPTY_SHA)
                    .header("x-amz-date", amzDate)
                    .header("Authorization", auth).GET().build();
            HttpResponse<byte[]> resp = HTTP.send(req, HttpResponse.BodyHandlers.ofByteArray());
            if (resp.statusCode() != 200) return null;
            byte[] bytes = resp.body();
            int len = Math.min(bytes.length, maxBytes);
            return new String(bytes, 0, len, StandardCharsets.UTF_8);
        } catch (Exception e) {
            return null;
        }
    }

    private boolean bucketChecked = false;

    private synchronized void ensureBucket() {
        if (bucketChecked) return;
        try {
            URI uri = URI.create(endpoint.replaceAll("/$", "") + "/" + bucket);
            String amzDate = AMZ.format(ZonedDateTime.now(ZoneOffset.UTC));
            String dateStamp = DATE.format(ZonedDateTime.now(ZoneOffset.UTC));
            String scope = dateStamp + "/" + region + "/s3/aws4_request";
            String host = uri.getHost() + (uri.getPort() > 0 ? ":" + uri.getPort() : "");
            TreeMap<String, String> headers = new TreeMap<>();
            headers.put("host", host);
            headers.put("x-amz-content-sha256", EMPTY_SHA);
            headers.put("x-amz-date", amzDate);
            String signedHeaders = String.join(";", headers.keySet());
            String canonicalHeaders = headers.entrySet().stream()
                    .map(e -> e.getKey() + ":" + e.getValue() + "\n").reduce("", String::concat);
            String canonicalRequest = "PUT\n" + uri.getRawPath() + "\n\n" + canonicalHeaders + "\n"
                    + signedHeaders + "\n" + EMPTY_SHA;
            String auth = "AWS4-HMAC-SHA256 Credential=" + accessKey + "/" + scope
                    + ", SignedHeaders=" + signedHeaders + ", Signature=" + sign(amzDate, scope, canonicalRequest);
            HttpRequest req = HttpRequest.newBuilder(uri).timeout(Duration.ofSeconds(10))
                    .header("x-amz-content-sha256", EMPTY_SHA)
                    .header("x-amz-date", amzDate)
                    .header("Authorization", auth)
                    .PUT(HttpRequest.BodyPublishers.noBody()).build();
            int status = HTTP.send(req, HttpResponse.BodyHandlers.discarding()).statusCode();
            if (status == 200 || status == 409) bucketChecked = true;
        } catch (Exception e) {
            // 后续 putObject/readObjectText 会再次报错
        }
    }

    private String sign(String amzDate, String scope, String canonicalRequest) {
        String stringToSign = "AWS4-HMAC-SHA256\n" + amzDate + "\n" + scope + "\n" + sha256Hex(
                canonicalRequest.getBytes(StandardCharsets.UTF_8));
        byte[] key = hmac(("AWS4" + secretKey).getBytes(StandardCharsets.UTF_8), DATE.format(ZonedDateTime.now(ZoneOffset.UTC)));
        key = hmac(key, region);
        key = hmac(key, "s3");
        key = hmac(key, "aws4_request");
        return HexFormat.of().formatHex(hmac(key, stringToSign));
    }

    private static byte[] hmac(byte[] key, String data) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            return mac.doFinal(data.getBytes(StandardCharsets.UTF_8));
        } catch (Exception e) {
            throw new IllegalStateException("SigV4 HMAC 失败", e);
        }
    }

    private static String sha256Hex(byte[] data) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(data));
        } catch (Exception e) {
            throw new IllegalStateException("SHA-256 不可用", e);
        }
    }

    private static String encodePath(String path) {
        StringBuilder sb = new StringBuilder();
        for (String seg : path.split("/", -1)) {
            if (sb.length() > 0) sb.append('/');
            sb.append(URLEncoder.encode(seg, StandardCharsets.UTF_8).replace("+", "%20"));
        }
        return sb.toString();
    }

    private static String canonicalQuery(Map<String, String> params) {
        StringBuilder sb = new StringBuilder();
        for (var e : new TreeMap<>(params).entrySet()) {
            if (sb.length() > 0) sb.append('&');
            sb.append(URLEncoder.encode(e.getKey(), StandardCharsets.UTF_8))
                    .append('=')
                    .append(URLEncoder.encode(e.getValue(), StandardCharsets.UTF_8).replace("+", "%20"));
        }
        return sb.toString();
    }

    public Map<String, Object> configSummary() {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("endpoint", endpoint);
        out.put("bucket", bucket);
        out.put("region", region);
        return out;
    }
}
