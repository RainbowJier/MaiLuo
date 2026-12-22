package com.example.admin.module.user;

import com.example.admin.module.department.Department;
import com.example.admin.module.role.Role;
import com.fasterxml.jackson.annotation.JsonFormat;

import java.time.LocalDateTime;

/**
 * 对外输出的用户信息，不含密码。
 */
public record UserVO(
        Long id,
        String username,
        String nickname,
        String email,
        String phone,
        Long roleId,
        String roleCode,
        String roleName,
        Long deptId,
        String deptName,
        Integer status,
        String remark,
        @JsonFormat(pattern = "yyyy-MM-dd HH:mm:ss") LocalDateTime createdAt) {

    public static UserVO of(User user, Role role, Department department) {
        return new UserVO(
                user.getId(),
                user.getUsername(),
                user.getNickname(),
                user.getEmail(),
                user.getPhone(),
                user.getRoleId(),
                role == null ? null : role.getRoleCode(),
                role == null ? null : role.getRoleName(),
                user.getDeptId(),
                department == null ? null : department.getDeptName(),
                user.getStatus(),
                user.getRemark(),
                user.getCreatedAt());
    }
}
