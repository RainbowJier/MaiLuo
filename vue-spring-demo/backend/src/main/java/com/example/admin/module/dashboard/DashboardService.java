package com.example.admin.module.dashboard;

import com.baomidou.mybatisplus.core.toolkit.Wrappers;
import com.example.admin.common.Status;
import com.example.admin.module.role.RoleMapper;
import com.example.admin.module.user.User;
import com.example.admin.module.user.UserMapper;
import com.example.admin.module.user.UserService;
import org.springframework.stereotype.Service;

@Service
public class DashboardService {

    private static final int RECENT_LIMIT = 5;

    private final UserMapper userMapper;
    private final RoleMapper roleMapper;
    private final UserService userService;

    public DashboardService(UserMapper userMapper, RoleMapper roleMapper, UserService userService) {
        this.userMapper = userMapper;
        this.roleMapper = roleMapper;
        this.userService = userService;
    }

    public DashboardStats stats() {
        long userTotal = count(userMapper.selectCount(null));
        long userActive = count(userMapper.selectCount(
                Wrappers.<User>lambdaQuery().eq(User::getStatus, Status.ENABLED)));
        long roleTotal = count(roleMapper.selectCount(null));
        return new DashboardStats(userTotal, userActive, roleTotal, userService.recent(RECENT_LIMIT));
    }

    /** selectCount 的返回值声明为可空，兜底成 0 */
    private static long count(Long value) {
        return value == null ? 0 : value;
    }
}
