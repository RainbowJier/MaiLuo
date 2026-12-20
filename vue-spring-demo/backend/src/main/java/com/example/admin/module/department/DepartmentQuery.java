package com.example.admin.module.department;

/**
 * 部门查询条件（GET 参数绑定）。
 */
public class DepartmentQuery {

    private long page = 1;
    private long size = 10;
    private String keyword;
    private Integer status;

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

    public long getSafePage() {
        return Math.max(1, page);
    }

    /** 上限 100，避免一次拉取过多数据 */
    public long getSafeSize() {
        return Math.min(100, Math.max(1, size));
    }
}
