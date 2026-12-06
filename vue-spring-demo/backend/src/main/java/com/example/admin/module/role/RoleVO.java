package com.example.admin.module.role;

import com.fasterxml.jackson.annotation.JsonFormat;

import java.time.LocalDateTime;

/**
 * 对外输出的角色信息。
 */
public record RoleVO(
        Long id,
        String roleCode,
        String roleName,
        Integer status,
        String remark,
        @JsonFormat(pattern = "yyyy-MM-dd HH:mm:ss") LocalDateTime createdAt) {

    public static RoleVO of(Role role) {
        return new RoleVO(
                role.getId(),
                role.getRoleCode(),
                role.getRoleName(),
                role.getStatus(),
                role.getRemark(),
                role.getCreatedAt());
    }
}
