package com.example.admin.common;

/**
 * 启用 / 停用状态（sys_user.status、sys_role.status 共用）。
 */
public final class Status {

    public static final int DISABLED = 0;
    public static final int ENABLED = 1;

    private Status() {
    }

    /** 入参状态校验：非 0 / 1 一律视为参数错误 */
    public static int require(Integer status) {
        if (status == null || (status != DISABLED && status != ENABLED)) {
            throw BusinessException.badRequest("状态取值只能为 0 或 1");
        }
        return status;
    }
}
