package com.example.admin.common;

import java.util.List;

/**
 * 分页结果：list 为当前页数据，total 为总条数，page / size 回显查询条件。
 */
public record PageResult<T>(List<T> list, long total, long page, long size) {
}
