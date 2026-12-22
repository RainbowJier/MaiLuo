package com.example.admin.module.user;

import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;

import static com.example.admin.common.Rules.EMAIL_MESSAGE;
import static com.example.admin.common.Rules.EMAIL_PATTERN;
import static com.example.admin.common.Rules.PASSWORD_MESSAGE;
import static com.example.admin.common.Rules.PASSWORD_PATTERN;
import static com.example.admin.common.Rules.PHONE_MESSAGE;
import static com.example.admin.common.Rules.PHONE_PATTERN;

/**
 * 新增用户入参。
 */
public record UserCreateRequest(
        @NotBlank(message = "用户名不能为空")
        @Pattern(regexp = "^[A-Za-z0-9_]{3,30}$", message = "用户名为 3-30 位字母、数字或下划线")
        String username,

        @NotBlank(message = "密码不能为空")
        @Pattern(regexp = PASSWORD_PATTERN, message = PASSWORD_MESSAGE)
        String password,

        @NotBlank(message = "昵称不能为空")
        @Size(max = 30, message = "昵称最多 30 个字符")
        String nickname,

        @Size(max = 100, message = "邮箱最多 100 个字符")
        @Pattern(regexp = EMAIL_PATTERN, message = EMAIL_MESSAGE)
        String email,

        @Pattern(regexp = PHONE_PATTERN, message = PHONE_MESSAGE)
        String phone,

        @NotNull(message = "请选择角色")
        Long roleId,

        @NotNull(message = "请选择部门")
        Long deptId,

        @NotNull(message = "请选择状态")
        @Min(value = 0, message = "状态取值只能为 0 或 1")
        @Max(value = 1, message = "状态取值只能为 0 或 1")
        Integer status,

        @Size(max = 200, message = "备注最多 200 个字符")
        String remark) {
}
