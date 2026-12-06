package com.example.admin.module.role;

import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;

/**
 * 角色新增 / 编辑入参。编辑时 roleCode 不生效（创建后不可修改），仅为复用同一份校验。
 */
public record RoleRequest(
        @NotBlank(message = "角色编码不能为空")
        @Pattern(regexp = "^[a-z][a-z0-9_]{1,29}$", message = "角色编码为 2-30 位小写字母、数字或下划线，且以字母开头")
        String roleCode,

        @NotBlank(message = "角色名称不能为空")
        @Size(max = 50, message = "角色名称最多 50 个字符")
        String roleName,

        @NotNull(message = "请选择状态")
        @Min(value = 0, message = "状态取值只能为 0 或 1")
        @Max(value = 1, message = "状态取值只能为 0 或 1")
        Integer status,

        @Size(max = 200, message = "备注最多 200 个字符")
        String remark) {
}
