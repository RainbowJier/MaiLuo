package com.example.admin.module.user;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;

import static com.example.admin.common.Rules.PASSWORD_MESSAGE;
import static com.example.admin.common.Rules.PASSWORD_PATTERN;

/**
 * 重置密码入参。
 */
public record UserPasswordRequest(
        @NotBlank(message = "密码不能为空")
        @Pattern(regexp = PASSWORD_PATTERN, message = PASSWORD_MESSAGE)
        String password) {
}
