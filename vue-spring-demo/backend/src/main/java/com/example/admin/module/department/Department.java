package com.example.admin.module.department;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import com.example.admin.common.BaseEntity;

/**
 * 部门。采用 parent_id 自引用表达树形层级，不建物理外键。
 */
@TableName("sys_department")
public class Department extends BaseEntity {

    @TableId(type = IdType.AUTO)
    private Long id;
    /** 唯一编码，如 sales / tech，创建后不可修改 */
    private String deptCode;
    private String deptName;
    /** 上级部门 ID，NULL 表示顶级部门 */
    private Long parentId;
    /** 排序号，数值越小越靠前 */
    private Integer sort;
    /** 1 启用，0 停用 */
    private Integer status;
    private String remark;

    public Long getId() {
        return id;
    }

    public void setId(Long id) {
        this.id = id;
    }

    public String getDeptCode() {
        return deptCode;
    }

    public void setDeptCode(String deptCode) {
        this.deptCode = deptCode;
    }

    public String getDeptName() {
        return deptName;
    }

    public void setDeptName(String deptName) {
        this.deptName = deptName;
    }

    public Long getParentId() {
        return parentId;
    }

    public void setParentId(Long parentId) {
        this.parentId = parentId;
    }

    public Integer getSort() {
        return sort;
    }

    public void setSort(Integer sort) {
        this.sort = sort;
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
