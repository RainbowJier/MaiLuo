package com.example.admin.common;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.HttpStatusCode;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.HttpRequestMethodNotSupportedException;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.MissingServletRequestParameterException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.context.request.WebRequest;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;
import org.springframework.web.servlet.resource.NoResourceFoundException;
import org.springframework.web.servlet.mvc.method.annotation.ResponseEntityExceptionHandler;
import org.springframework.validation.FieldError;

/**
 * 把所有异常收敛成统一响应体 {@link Result}：code = HTTP 状态码，message 为可直接展示的中文说明。
 */
@RestControllerAdvice
public class GlobalExceptionHandler extends ResponseEntityExceptionHandler {

    private static final Logger log = LoggerFactory.getLogger(GlobalExceptionHandler.class);

    @ExceptionHandler(BusinessException.class)
    public ResponseEntity<Result<Void>> handleBusiness(BusinessException e) {
        return build(e.getCode(), e.getMessage());
    }

    /** 唯一索引等约束兜底：并发下「先查后插」仍可能撞库 */
    @ExceptionHandler(DataIntegrityViolationException.class)
    public ResponseEntity<Result<Void>> handleDataIntegrity(DataIntegrityViolationException e) {
        log.warn("数据约束冲突: {}", e.getMostSpecificCause().getMessage());
        return build(HttpStatus.CONFLICT.value(), "数据已存在或仍被引用，操作被拒绝");
    }

    @ExceptionHandler(Exception.class)
    public ResponseEntity<Result<Void>> handleUnexpected(Exception e) {
        log.error("未处理的异常", e);
        return build(HttpStatus.INTERNAL_SERVER_ERROR.value(), "服务器内部错误");
    }

    /** Spring MVC 内置异常（参数校验、请求体不可读、404、405 等）由父类分发到这里，统一换掉英文默认信息 */
    @Override
    protected ResponseEntity<Object> handleExceptionInternal(Exception ex, Object body, HttpHeaders headers,
                                                             HttpStatusCode status, WebRequest request) {
        return ResponseEntity.status(status).headers(headers)
                .body(Result.of(status.value(), messageOf(ex, status), null));
    }

    private static String messageOf(Exception ex, HttpStatusCode status) {
        if (ex instanceof MethodArgumentNotValidException e) {
            // GET 参数绑定失败（如 page=abc）的默认信息是英文长句，换成可读提示
            return e.getBindingResult().getFieldErrors().stream()
                    .findFirst()
                    .map(GlobalExceptionHandler::readableFieldMessage)
                    .orElse("参数校验失败");
        }
        if (ex instanceof HttpMessageNotReadableException) {
            return "请求体格式不正确";
        }
        if (ex instanceof NoResourceFoundException) {
            return "接口不存在";
        }
        if (ex instanceof HttpRequestMethodNotSupportedException) {
            return "请求方法不支持";
        }
        if (ex instanceof MissingServletRequestParameterException e) {
            return "缺少参数：" + e.getParameterName();
        }
        if (ex instanceof MethodArgumentTypeMismatchException e) {
            return "参数格式不正确：" + e.getName();
        }
        if (status.is5xxServerError()) {
            log.error("请求处理失败", ex);
            return "服务器内部错误";
        }
        return ex.getMessage() != null ? ex.getMessage() : status.toString();
    }

    /** 类型绑定失败的错误码以 typeMismatch 开头（FieldError#isTypeMismatch 在 Spring 7 中已移除） */
    private static String readableFieldMessage(FieldError f) {
        boolean typeMismatch = f.getCodes() != null
                && java.util.Arrays.stream(f.getCodes()).anyMatch(c -> c != null && c.startsWith("typeMismatch"));
        return typeMismatch ? "参数格式不正确：" + f.getField() : f.getDefaultMessage();
    }

    private static ResponseEntity<Result<Void>> build(int code, String message) {
        return ResponseEntity.status(code).body(Result.of(code, message, null));
    }
}
