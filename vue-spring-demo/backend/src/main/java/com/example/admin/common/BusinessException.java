package com.example.admin.common;

import org.springframework.http.HttpStatus;

/**
 * 业务异常：message 会直接展示给前端，code 与 HTTP 状态码保持一致。
 */
public class BusinessException extends RuntimeException {

    private final int code;

    public BusinessException(HttpStatus status, String message) {
        super(message);
        this.code = status.value();
    }

    public static BusinessException badRequest(String message) {
        return new BusinessException(HttpStatus.BAD_REQUEST, message);
    }

    public static BusinessException unauthorized(String message) {
        return new BusinessException(HttpStatus.UNAUTHORIZED, message);
    }

    public static BusinessException forbidden(String message) {
        return new BusinessException(HttpStatus.FORBIDDEN, message);
    }

    public static BusinessException notFound(String message) {
        return new BusinessException(HttpStatus.NOT_FOUND, message);
    }

    public static BusinessException conflict(String message) {
        return new BusinessException(HttpStatus.CONFLICT, message);
    }

    public int getCode() {
        return code;
    }
}
