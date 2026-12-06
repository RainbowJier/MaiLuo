package com.example.admin.module.dashboard;

import com.example.admin.module.user.UserVO;

import java.util.List;

/**
 * 首页看板统计。
 */
public record DashboardStats(
        long userTotal,
        long userActive,
        long roleTotal,
        List<UserVO> recentUsers) {
}
