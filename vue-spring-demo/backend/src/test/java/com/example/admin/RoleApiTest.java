package com.example.admin;

import com.jayway.jsonpath.JsonPath;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 角色管理：增删改查、编码唯一且不可改、内置角色与「仍被引用」的删除保护。
 */
class RoleApiTest extends BaseApiTest {

    @Test
    void createUpdateAndRejectDuplicate() throws Exception {
        String created = body(postJson("/api/roles", roleRequest("qa_role", "测试角色", 1), adminToken())
                .andExpect(status().isOk()));
        long id = longAt(created, "$.data.id");
        assertThat(stringAt(created, "$.data.roleCode")).isEqualTo("qa_role");

        // 编码重复 / 格式非法 / 名称为空
        postJson("/api/roles", roleRequest("qa_role", "测试角色", 1), adminToken())
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value(409));
        postJson("/api/roles", roleRequest("Bad-Code", "非法编码", 1), adminToken())
                .andExpect(status().isBadRequest());
        postJson("/api/roles", roleRequest("qa_blank", "", 1), adminToken())
                .andExpect(status().isBadRequest());

        // 编辑只改名称 / 状态 / 备注；请求里改动的 roleCode 被忽略
        putJson("/api/roles/" + id, roleRequest("qa_renamed", "测试角色-改", 1), adminToken())
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.roleName").value("测试角色-改"))
                .andExpect(jsonPath("$.data.roleCode").value("qa_role"));

        String all = body(getJson("/api/roles/all", adminToken()).andExpect(status().isOk()));
        assertThat(JsonPath.<List<String>>read(all, "$.data[?(@.roleCode == 'qa_role')].roleCode"))
                .containsExactly("qa_role");
    }

    @Test
    void pageFiltersByKeyword() throws Exception {
        postJson("/api/roles", roleRequest("qa_page", "分页测试角色", 1), adminToken()).andExpect(status().isOk());

        String byCode = body(getJson("/api/roles?keyword=qa_page", adminToken()).andExpect(status().isOk()));
        assertThat(longAt(byCode, "$.data.total")).isEqualTo(1);
        assertThat(stringAt(byCode, "$.data.list[0].roleCode")).isEqualTo("qa_page");

        // 中文关键字按名称模糊匹配
        String byName = body(getJson("/api/roles?keyword=分页测试", adminToken()).andExpect(status().isOk()));
        assertThat(longAt(byName, "$.data.total")).isEqualTo(1);
    }

    @Test
    void deleteRefusesBuiltinAndInUseRoles() throws Exception {
        long roleId = longAt(body(postJson("/api/roles", roleRequest("qa_guard", "删除保护测试", 1), adminToken())
                .andExpect(status().isOk())), "$.data.id");
        long userId = createUser("u_role_guard", "角色占用测试", roleId);

        // 仍被用户引用：没有物理外键，由应用层拦截
        deleteJson("/api/roles/" + roleId, adminToken())
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value(409));

        // 释放占用后可删除
        deleteJson("/api/users/" + userId, adminToken()).andExpect(status().isOk());
        deleteJson("/api/roles/" + roleId, adminToken()).andExpect(status().isOk());
        String after = body(getJson("/api/roles?keyword=qa_guard", adminToken()).andExpect(status().isOk()));
        assertThat(longAt(after, "$.data.total")).isZero();

        // 内置 admin 角色：不可删除、不可停用
        deleteJson("/api/roles/" + ROLE_ADMIN, adminToken()).andExpect(status().isConflict());
        putJson("/api/roles/" + ROLE_ADMIN, roleRequest("admin", "超级管理员", 0), adminToken())
                .andExpect(status().isConflict());
        deleteJson("/api/roles/999999", adminToken()).andExpect(status().isNotFound());
    }
}
