package com.example.admin;

import com.jayway.jsonpath.JsonPath;
import org.junit.jupiter.api.Test;

import java.util.LinkedHashMap;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 用户管理：增删改查、分页搜索、启停、重置密码、保护规则，以及看板统计。
 */
class UserApiTest extends BaseApiTest {

    @Test
    void createThenRejectDuplicateAndInvalidInput() throws Exception {
        String created = body(postJson("/api/users",
                newUserRequest("u_dup", "重复校验", ROLE_OPERATOR, null, null), adminToken())
                .andExpect(status().isOk()));
        assertThat(stringAt(created, "$.data.username")).isEqualTo("u_dup");
        assertThat(stringAt(created, "$.data.roleCode")).isEqualTo("operator");
        assertThat(created).doesNotContain("password");

        // 用户名重复
        postJson("/api/users", newUserRequest("u_dup", "重复校验", ROLE_OPERATOR, null, null), adminToken())
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value(409))
                .andExpect(jsonPath("$.message").value("用户名已存在"));
        // 缺少必填字段（角色 / 状态）
        postJson("/api/users", Map.of("username", "u_missing", "password", PASSWORD, "nickname", "缺角色"), adminToken())
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value(400));
        // 角色不存在
        postJson("/api/users", newUserRequest("u_bad_role", "角色不存在", 999999, null, null), adminToken())
                .andExpect(status().isBadRequest());
    }

    @Test
    void pageFiltersByKeywordAndClampsPaging() throws Exception {
        createUser("u_search", "搜索测试员", ROLE_VIEWER);

        String json = body(getJson("/api/users?keyword=u_search&page=1&size=10", adminToken())
                .andExpect(status().isOk()));
        assertThat(longAt(json, "$.data.list.length()")).isEqualTo(1);
        assertThat(stringAt(json, "$.data.list[0].username")).isEqualTo("u_search");
        assertThat(longAt(json, "$.data.total")).isEqualTo(1);
        assertThat(longAt(json, "$.data.page")).isEqualTo(1);
        assertThat(longAt(json, "$.data.size")).isEqualTo(10);

        // 分页：两页各取 5 条且互不重叠，total 与整表一致
        String first = body(getJson("/api/users?page=1&size=5", adminToken()).andExpect(status().isOk()));
        String second = body(getJson("/api/users?page=2&size=5", adminToken()).andExpect(status().isOk()));
        assertThat(longAt(first, "$.data.list.length()")).isEqualTo(5);
        assertThat(longAt(second, "$.data.list.length()")).isEqualTo(5);
        assertThat(longAt(first, "$.data.total")).isGreaterThanOrEqualTo(12);
        assertThat(longAt(first, "$.data.total")).isEqualTo(longAt(second, "$.data.total"));
        assertThat(longAt(first, "$.data.list[0].id")).isNotEqualTo(longAt(second, "$.data.list[0].id"));

        // 非法分页参数被钳制到安全范围
        String clamped = body(getJson("/api/users?page=0&size=9999", adminToken()).andExpect(status().isOk()));
        assertThat(longAt(clamped, "$.data.page")).isEqualTo(1);
        assertThat(longAt(clamped, "$.data.size")).isEqualTo(100);
    }

    @Test
    void updateEditsProfileAndClearsOptionalFields() throws Exception {
        long id = createUser("u_update", "更新前", ROLE_OPERATOR, "u_update@example.com", "13900000001");

        putJson("/api/users/" + id, updateRequest("更新后", ROLE_VIEWER, null, "", "  "), adminToken())
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.nickname").value("更新后"))
                .andExpect(jsonPath("$.data.roleCode").value("viewer"));

        // 可选字段留空后真正清空（存 NULL，而不是保留旧值）
        String json = body(getJson("/api/users/" + id, adminToken()).andExpect(status().isOk()));
        assertThat(JsonPath.<Object>read(json, "$.data.email")).isNull();
        assertThat(JsonPath.<Object>read(json, "$.data.phone")).isNull();
        assertThat(JsonPath.<Object>read(json, "$.data.remark")).isNull();

        putJson("/api/users/" + id, updateRequest("更新后", 999999, null, null, null), adminToken())
                .andExpect(status().isBadRequest());
        putJson("/api/users/999999", updateRequest("不存在", ROLE_VIEWER, null, null, null), adminToken())
                .andExpect(status().isNotFound());
    }

    @Test
    void disablingUserBlocksLoginAndBuiltinAdminIsProtected() throws Exception {
        long id = createUser("u_status", "停用测试", ROLE_VIEWER);

        putJson("/api/users/" + id + "/status", Map.of("status", 0), adminToken()).andExpect(status().isOk());
        postJson("/api/auth/login", Map.of("username", "u_status", "password", PASSWORD), null)
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value(403));

        putJson("/api/users/" + id + "/status", Map.of("status", 1), adminToken()).andExpect(status().isOk());
        assertThat(login("u_status", PASSWORD)).isNotBlank();

        // 状态只接受 0 / 1
        putJson("/api/users/" + id + "/status", Map.of("status", 2), adminToken())
                .andExpect(status().isBadRequest());

        // 内置管理员不可停用
        long adminId = longAt(body(getJson("/api/auth/me", adminToken()).andExpect(status().isOk())), "$.data.id");
        putJson("/api/users/" + adminId + "/status", Map.of("status", 0), adminToken())
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.message").value("内置管理员不可停用"));
    }

    @Test
    void resetPasswordTakesEffectImmediately() throws Exception {
        long id = createUser("u_pwd", "改密测试", ROLE_OPERATOR);

        putJson("/api/users/" + id + "/password", Map.of("password", "NewPass12#"), adminToken())
                .andExpect(status().isOk());
        assertThat(login("u_pwd", "NewPass12#")).isNotBlank();
        postJson("/api/auth/login", Map.of("username", "u_pwd", "password", PASSWORD), null)
                .andExpect(status().isUnauthorized());

        // 不符合密码规则
        putJson("/api/users/" + id + "/password", Map.of("password", "123"), adminToken())
                .andExpect(status().isBadRequest());
    }

    @Test
    void deleteRespectsBuiltinAdminAndSelfProtection() throws Exception {
        long id = createUser("u_del", "删除测试", ROLE_VIEWER);
        long adminId = longAt(body(getJson("/api/auth/me", adminToken()).andExpect(status().isOk())), "$.data.id");

        // admin 既是内置账号又是当前登录人，两条规则都会拦截
        deleteJson("/api/users/" + adminId, adminToken()).andExpect(status().isConflict());

        deleteJson("/api/users/" + id, adminToken()).andExpect(status().isOk());
        getJson("/api/users/" + id, adminToken()).andExpect(status().isNotFound());
        deleteJson("/api/users/" + id, adminToken()).andExpect(status().isNotFound());
    }

    @Test
    void builtinAdminRoleAndPasswordAreImmutable() throws Exception {
        long adminId = longAt(body(getJson("/api/auth/me", adminToken()).andExpect(status().isOk())), "$.data.id");

        // 改内置管理员的角色被拒绝
        putJson("/api/users/" + adminId, updateRequest("超级管理员", ROLE_VIEWER, null, null, null), adminToken())
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.message").value("内置管理员的角色不可变更"));
        // 重置内置管理员的密码被拒绝
        putJson("/api/users/" + adminId + "/password", Map.of("password", "Hacked123"), adminToken())
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.message").value("内置管理员的密码不可在此重置"));
        // 保持原角色的普通编辑不受影响
        putJson("/api/users/" + adminId, updateRequest("超级管理员", ROLE_ADMIN, null, null, null), adminToken())
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.roleCode").value("admin"));
    }

    @Test
    void malformedPagingParamsReturnReadableMessage() throws Exception {
        getJson("/api/users?page=abc", adminToken())
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.message").value("参数格式不正确：page"));
        getJson("/api/roles?size=xyz", adminToken())
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.message").value("参数格式不正确：size"));
    }

    @Test
    void dashboardReportsCountsAndRecentUsers() throws Exception {
        String before = body(getJson("/api/dashboard/stats", adminToken()).andExpect(status().isOk()));
        assertThat(longAt(before, "$.data.userTotal")).isGreaterThanOrEqualTo(12);
        assertThat(longAt(before, "$.data.userActive")).isLessThanOrEqualTo(longAt(before, "$.data.userTotal"));
        assertThat(longAt(before, "$.data.roleTotal")).isGreaterThanOrEqualTo(3);
        int recent = ((Number) JsonPath.read(before, "$.data.recentUsers.length()")).intValue();
        assertThat(recent).isGreaterThan(0).isLessThanOrEqualTo(5);

        // 最新创建的用户排在「最近新增」首位，总数同步 +1
        long newest = createUser("u_dash", "看板测试", ROLE_OPERATOR);
        String after = body(getJson("/api/dashboard/stats", adminToken()).andExpect(status().isOk()));
        assertThat(longAt(after, "$.data.recentUsers[0].id")).isEqualTo(newest);
        assertThat(longAt(after, "$.data.userTotal")).isEqualTo(longAt(before, "$.data.userTotal") + 1);
    }

    /** 编辑用户的请求体；可选字段传 null / 空白表示清空 */
    private static Map<String, Object> updateRequest(String nickname, long roleId, String email, String phone, String remark) {
        Map<String, Object> req = new LinkedHashMap<>();
        req.put("nickname", nickname);
        req.put("email", email);
        req.put("phone", phone);
        req.put("roleId", roleId);
        req.put("status", 1);
        req.put("remark", remark);
        return req;
    }
}
