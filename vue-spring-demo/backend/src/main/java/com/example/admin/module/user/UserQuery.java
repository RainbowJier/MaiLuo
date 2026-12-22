package com.example.admin.module.user;

/**
 * 分页查询条件（GET 参数绑定）。
 */
public class UserQuery {

    private long page = 1;
    private long size = 10;
    /** 模糊匹配用户名 / 昵称 / 手机号 */
    private String keyword;
    private Integer status;
    private Long roleId;
    private Long deptId;

    public long getPage() {
        return page;
    }

    public void setPage(long page) {
        this.page = page;
    }

    public long getSize() {
        return size;
    }

    public void setSize(long size) {
        this.size = size;
    }

    public String getKeyword() {
        return keyword;
    }

    public void setKeyword(String keyword) {
        this.keyword = keyword;
    }

    public Integer getStatus() {
        return status;
    }

    public void setStatus(Integer status) {
        this.status = status;
    }

    public Long getRoleId() {
        return roleId;
    }

    public void setRoleId(Long roleId) {
        this.roleId = roleId;
    }

    public Long getDeptId() {
        return deptId;
    }

    public void setDeptId(Long deptId) {
        this.deptId = deptId;
    }

    public long getSafePage() {
        return Math.max(1, page);
    }

    /** 上限 100，避免一次拉取过多数据 */
    public long getSafeSize() {
        return Math.min(100, Math.max(1, size));
    }
}
