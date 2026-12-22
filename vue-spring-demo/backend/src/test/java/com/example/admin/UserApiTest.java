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

    @Test
    void createUserRequiresEnabledExistingDepartment() throws Exception {
        long enabledDeptId = createDept("u_test_dept_ok", "用户测试启用部", 1);
        long disabledDeptId = createDept("u_test_dept_off", "用户测试停用部", 0);

        // 新增用户缺少 deptId -> 400
        Map<String, Object> missingDept = newUserRequest("u_dept_missing", "缺部门用户", ROLE_VIEWER, null, null);
        missingDept.remove("deptId");
        postJson("/api/users", missingDept, adminToken())
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value(400))
                .andExpect(jsonPath("$.message").value("请选择部门"));

        // 部门不存在 -> 400
        postJson("/api/users", newUserRequestWithDept("u_dept_notfound", "不存在部门用户", ROLE_VIEWER, 999999L), adminToken())
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value(400))
                .andExpect(jsonPath("$.message").value("部门不存在"));

        // 选择停用部门 -> 400
        postJson("/api/users", newUserRequestWithDept("u_dept_disabled", "停用部门用户", ROLE_VIEWER, disabledDeptId), adminToken())
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value(400))
                .andExpect(jsonPath("$.message").value("停用部门不能作为用户的归属部门"));

        // 选择启用部门 -> 200 且响应包含 deptId / deptName
        String created = body(postJson("/api/users",
                newUserRequestWithDept("u_dept_valid", "有效部门用户", ROLE_OPERATOR, enabledDeptId), adminToken())
                .andExpect(status().isOk()));
        assertThat(longAt(created, "$.data.deptId")).isEqualTo(enabledDeptId);
        assertThat(stringAt(created, "$.data.deptName")).isEqualTo("用户测试启用部");
    }

    @Test
    void updateUserDepartmentChangesAndAllowsKeepingDisabledOriginalDept() throws Exception {
        long deptA = createDept("u_test_dept_a", "用户改部门A", 1);
        long deptB = createDept("u_test_dept_b", "用户改部门B", 1);
        long deptDisabled = createDept("u_test_dept_c_off", "用户改部门停用C", 0);

        long userId = createUserInDept("u_dept_move", "部门迁移用户", ROLE_OPERATOR, deptA);

        // 编辑改选到其他启用部门生效
        String moved = body(putJson("/api/users/" + userId,
                updateRequestWithDept("部门迁移用户-已迁", ROLE_OPERATOR, deptB, "改选部门"), adminToken())
                .andExpect(status().isOk()));
        assertThat(longAt(moved, "$.data.deptId")).isEqualTo(deptB);
        assertThat(stringAt(moved, "$.data.deptName")).isEqualTo("用户改部门B");

        // 编辑时改选停用部门被拒，原部门不变
        putJson("/api/users/" + userId,
                updateRequestWithDept("部门迁移用户-失败", ROLE_OPERATOR, deptDisabled, "改选停用"), adminToken())
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value(400))
                .andExpect(jsonPath("$.message").value("停用部门不能作为用户的归属部门"));

        String afterReject = body(getJson("/api/users/" + userId, adminToken()).andExpect(status().isOk()));
        assertThat(longAt(afterReject, "$.data.deptId")).isEqualTo(deptB);

        // 原部门停用后，未改 deptId 时仍可保存其他字段
        putJson("/api/departments/" + deptB + "/status", Map.of("status", 0), adminToken())
                .andExpect(status().isOk());
        String savedWithOldDisabled = body(putJson("/api/users/" + userId,
                updateRequestWithDept("部门迁移用户-保留原停用部门", ROLE_OPERATOR, deptB, "未改部门"), adminToken())
                .andExpect(status().isOk()));
        assertThat(stringAt(savedWithOldDisabled, "$.data.nickname")).isEqualTo("部门迁移用户-保留原停用部门");
        assertThat(longAt(savedWithOldDisabled, "$.data.deptId")).isEqualTo(deptB);
        assertThat(stringAt(savedWithOldDisabled, "$.data.deptName")).isEqualTo("用户改部门B");
    }

    @Test
    void omittedDepartmentIsPreservedButExplicitNullClearsIt() throws Exception {
        long deptId = createDept("u_dept_omitted", "兼容旧客户端部门", 1);
        long userId = createUserInDept("u_dept_omitted", "兼容用户", ROLE_VIEWER, deptId);
        String preserved = body(putJson("/api/users/" + userId,
                updateRequest("旧客户端编辑", ROLE_VIEWER, null, null, null), adminToken())
                .andExpect(status().isOk()));
        assertThat(longAt(preserved, "$.data.deptId")).isEqualTo(deptId);
        String cleared = body(putJson("/api/users/" + userId,
                updateRequestWithDept("清空部门", ROLE_VIEWER, null, null), adminToken())
                .andExpect(status().isOk()));
        assertThat(JsonPath.<Object>read(cleared, "$.data.deptId")).isNull();
        String reloaded = body(getJson("/api/users/" + userId, adminToken()).andExpect(status().isOk()));
        assertThat(JsonPath.<Object>read(reloaded, "$.data.deptId")).isNull();
    }

    @Test
    void pageFiltersByDeptIdEvenAfterDepartmentDisabled() throws Exception {
        long deptFilterA = createDept("u_test_dept_fa", "筛选部门甲", 1);
        long deptFilterB = createDept("u_test_dept_fb", "筛选部门乙", 1);
        createUserInDept("u_dept_filter_a", "筛选甲用户", ROLE_VIEWER, deptFilterA);
        createUserInDept("u_dept_filter_b", "筛选乙用户", ROLE_VIEWER, deptFilterB);

        String filtered = body(getJson("/api/users?deptId=" + deptFilterA + "&page=1&size=10", adminToken())
                .andExpect(status().isOk()));
        assertThat(longAt(filtered, "$.data.total")).isEqualTo(1);
        assertThat(stringAt(filtered, "$.data.list[0].username")).isEqualTo("u_dept_filter_a");
        assertThat(longAt(filtered, "$.data.list[0].deptId")).isEqualTo(deptFilterA);
        assertThat(stringAt(filtered, "$.data.list[0].deptName")).isEqualTo("筛选部门甲");

        // 停用部门后仍可按原部门筛选与展示
        putJson("/api/departments/" + deptFilterA + "/status", Map.of("status", 0), adminToken())
                .andExpect(status().isOk());
        String filteredAfterOff = body(getJson("/api/users?deptId=" + deptFilterA + "&page=1&size=10", adminToken())
                .andExpect(status().isOk()));
        assertThat(longAt(filteredAfterOff, "$.data.total")).isEqualTo(1);
        assertThat(longAt(filteredAfterOff, "$.data.list[0].deptId")).isEqualTo(deptFilterA);
        assertThat(stringAt(filteredAfterOff, "$.data.list[0].deptName")).isEqualTo("筛选部门甲");
    }

    private long createDept(String deptCode, String deptName, int status) throws Exception {
        Map<String, Object> req = new LinkedHashMap<>();
        req.put("deptCode", deptCode);
        req.put("deptName", deptName);
        req.put("parentId", null);
        req.put("sort", 0);
        req.put("status", status);
        req.put("remark", "用户测试部门");
        String json = body(postJson("/api/departments", req, adminToken()).andExpect(status().isOk()));
        return longAt(json, "$.data.id");
    }

    private long createUserInDept(String username, String nickname, long roleId, long deptId) throws Exception {
        String json = body(postJson("/api/users",
                newUserRequestWithDept(username, nickname, roleId, deptId), adminToken())
                .andExpect(status().isOk()));
        return longAt(json, "$.data.id");
    }

    private Map<String, Object> newUserRequestWithDept(String username, String nickname, long roleId, long deptId) {
        Map<String, Object> req = newUserRequest(username, nickname, roleId, null, null);
        req.put("deptId", deptId);
        return req;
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

    private static Map<String, Object> updateRequestWithDept(String nickname, long roleId, Long deptId, String remark) {
        Map<String, Object> req = updateRequest(nickname, roleId, null, null, remark);
        req.put("deptId", deptId);
        return req;
    }
}
