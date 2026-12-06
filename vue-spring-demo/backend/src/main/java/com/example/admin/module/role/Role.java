package com.example.admin.module.role;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import com.example.admin.common.BaseEntity;

/**
 * 角色。本项目的角色只用于给用户分组与展示，不挂菜单 / 按钮权限。
 */
@TableName("sys_role")
public class Role extends BaseEntity {

    @TableId(type = IdType.AUTO)
    private Long id;
    /** 唯一编码，如 admin / operator，创建后不可修改 */
    private String roleCode;
    private String roleName;
    /** 1 启用，0 停用 */
    private Integer status;
    private String remark;

    public Long getId() {
        return id;
    }

    public void setId(Long id) {
        this.id = id;
    }

    public String getRoleCode() {
        return roleCode;
    }

    public void setRoleCode(String roleCode) {
        this.roleCode = roleCode;
    }

    public String getRoleName() {
        return roleName;
    }

    public void setRoleName(String roleName) {
        this.roleName = roleName;
    }

    public Integer getStatus() {
        return status;
    }

    public void setStatus(Integer status) {
        this.status = status;
    }

    public String getRemark() {
        return remark;
    }

    public void setRemark(String remark) {
        this.remark = remark;
    }
}
