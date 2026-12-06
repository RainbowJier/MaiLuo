package com.example.admin.module.user;

import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotNull;

/**
 * 启用 / 停用入参。
 */
public record UserStatusRequest(
        @NotNull(message = "请选择状态")
        @Min(value = 0, message = "状态取值只能为 0 或 1")
        @Max(value = 1, message = "状态取值只能为 0 或 1")
        Integer status) {
}
