package com.example.admin.security;

import com.example.admin.module.user.UserVO;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.jwt.Jwt;

/**
 * 当前登录人（由 JWT 还原）：id 用于「不能删除自己」这类自身校验。
 */
public record LoginUser(Long id, String username, String roleCode) {

    /** 从 SecurityContext 取当前登录人；接口层只在已鉴权的路径上调用，因此一定存在 */
    public static LoginUser current() {
        Authentication authentication = SecurityContextHolder.getContext().getAuthentication();
        if (authentication != null && authentication.getPrincipal() instanceof Jwt jwt) {
            return from(jwt);
        }
        throw new IllegalStateException("当前请求未携带有效的登录信息");
    }

    public static LoginUser from(Jwt jwt) {
        Object uid = jwt.getClaim("uid");
        Long id = uid instanceof Number number ? number.longValue() : Long.valueOf(String.valueOf(uid));
        return new LoginUser(id, jwt.getSubject(), jwt.getClaimAsString("role"));
    }
}
