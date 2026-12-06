package com.example.admin.module.auth;

import com.example.admin.module.user.UserVO;

/**
 * 登录成功后返回：访问令牌 + 用户信息。
 */
public record LoginResponse(String token, UserVO user) {
}
