package io.knowledgehub.platform.web;

import java.util.Map;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.bind.MissingServletRequestParameterException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;

/** 全局异常映射：任何异常均返回统一错误体，且不泄漏原始堆栈/内部消息。 */
@RestControllerAdvice
public class ApiExceptionHandler {

    @ExceptionHandler(ApiException.class)
    public ResponseEntity<?> handleApi(ApiException e) {
        return ApiResponse.error(e.code(), e.getMessage(), TenantContext.traceId(), e.status(), e.details());
    }

    @ExceptionHandler({HttpMessageNotReadableException.class, MissingServletRequestParameterException.class,
            MethodArgumentTypeMismatchException.class, IllegalArgumentException.class})
    public ResponseEntity<?> handleBadRequest(Exception e) {
        return ApiResponse.error("INVALID_REQUEST", "请求参数不合法", TenantContext.traceId(),
                HttpStatus.BAD_REQUEST, Map.of());
    }

    @ExceptionHandler(Exception.class)
    public ResponseEntity<?> handleOther(Exception e) {
        // 服务端记录堆栈供排障，响应体不泄漏原始异常消息
        System.err.println("[ApiExceptionHandler] " + TenantContext.traceId() + " " + e);
        e.printStackTrace(System.err);
        return ApiResponse.error("INTERNAL_ERROR", "服务内部错误，请稍后重试", TenantContext.traceId(),
                HttpStatus.INTERNAL_SERVER_ERROR, Map.of());
    }
}
