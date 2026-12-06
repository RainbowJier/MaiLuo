package com.example.admin;

import org.junit.jupiter.api.Test;

import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 认证与鉴权：登录、401 / 404 的统一响应。
 */
class AuthApiTest extends BaseApiTest {

    @Test
    void loginSucceedsWithSeededAdmin() throws Exception {
        String json = body(postJson("/api/auth/login", Map.of("username", "admin", "password", "admin123"), null)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(0)));

        assertThat(stringAt(json, "$.data.token")).isNotBlank();
        assertThat(stringAt(json, "$.data.user.username")).isEqualTo("admin");
        assertThat(stringAt(json, "$.data.user.roleCode")).isEqualTo("admin");
        // 任何响应都不能带出密码字段
        assertThat(json).doesNotContain("password");
    }

    @Test
    void loginRejectsWrongPassword() throws Exception {
        postJson("/api/auth/login", Map.of("username", "admin", "password", "wrong-password"), null)
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.code").value(401));
    }

    @Test
    void loginRejectsBlankFields() throws Exception {
        postJson("/api/auth/login", Map.of("username", "", "password", "admin123"), null)
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value(400));
    }

    @Test
    void protectedApiRequiresToken() throws Exception {
        getJson("/api/users", null)
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.code").value(401))
                .andExpect(jsonPath("$.message").value("未登录或登录已过期"));
    }

    @Test
    void protectedApiRejectsForgedToken() throws Exception {
        getJson("/api/users", "not-a-jwt")
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.code").value(401));
    }

    @Test
    void meReturnsCurrentUser() throws Exception {
        getJson("/api/auth/me", adminToken())
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.username").value("admin"))
                .andExpect(jsonPath("$.data.roleName").value("超级管理员"));
    }

    @Test
    void meRejectsDisabledAccount() throws Exception {
        long id = createUser("u_me", "停用后访问me", ROLE_VIEWER);
        String token = login("u_me", PASSWORD);
        getJson("/api/auth/me", token).andExpect(status().isOk());

        // 令牌未过期但账号已停用：me 按未登录处理，前端会据此清令牌回到登录页
        putJson("/api/users/" + id + "/status", Map.of("status", 0), adminToken()).andExpect(status().isOk());
        getJson("/api/auth/me", token)
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.message").value("账号已停用，请联系管理员"));
    }

    @Test
    void unknownPathReturnsJson404() throws Exception {
        getJson("/api/no-such-endpoint", adminToken())
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.code").value(404));
    }
}
