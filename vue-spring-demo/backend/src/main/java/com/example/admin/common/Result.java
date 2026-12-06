package com.example.admin.common;

/**
 * 统一响应体。成功时 code = 0；失败时 code 与 HTTP 状态码相同，message 可直接展示给用户。
 */
public record Result<T>(int code, String message, T data) {

    public static <T> Result<T> ok(T data) {
        return new Result<>(0, "ok", data);
    }

    public static Result<Void> ok() {
        return ok(null);
    }

    public static <T> Result<T> of(int code, String message, T data) {
        return new Result<>(code, message, data);
    }
}
