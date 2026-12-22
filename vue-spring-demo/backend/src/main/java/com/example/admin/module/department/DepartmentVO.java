package com.example.admin.module.department;

import com.fasterxml.jackson.annotation.JsonFormat;

import java.time.LocalDateTime;
import java.util.List;

/**
 * 对外输出的部门信息（支持树形节点与详情展示）。
 */
public record DepartmentVO(
        Long id,
        String deptCode,
        String deptName,
        Long parentId,
        String parentName,
        Integer sort,
        Integer status,
        String remark,
        @JsonFormat(pattern = "yyyy-MM-dd HH:mm:ss") LocalDateTime createdAt,
        @JsonFormat(pattern = "yyyy-MM-dd HH:mm:ss") LocalDateTime updatedAt,
        List<DepartmentVO> children) {

    public static DepartmentVO of(Department dept, String parentName) {
        return of(dept, parentName, List.of());
    }

    public static DepartmentVO of(Department dept, String parentName, List<DepartmentVO> children) {
        return new DepartmentVO(
                dept.getId(),
                dept.getDeptCode(),
                dept.getDeptName(),
                dept.getParentId(),
                parentName,
                dept.getSort(),
                dept.getStatus(),
                dept.getRemark(),
                dept.getCreatedAt(),
                dept.getUpdatedAt(),
                children == null ? List.of() : children);
    }

    /** 用户表单下拉选项 */
    public record Option(Long id, String deptName, Long parentId) {
        public static Option of(Department dept) {
            return new Option(dept.getId(), dept.getDeptName(), dept.getParentId());
        }
    }
}
