package com.example.admin;

import com.jayway.jsonpath.JsonPath;
import org.junit.jupiter.api.BeforeEach;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import tools.jackson.databind.ObjectMapper;

import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 接口测试基类：启动完整应用（H2 内存库 + 真实安全过滤器链），通过 MockMvc 走 HTTP。
 * 各测试类共享同一个应用上下文与内存库，因此测试数据一律使用互不重复的用户名 / 角色编码。
 */
@SpringBootTest
@AutoConfigureMockMvc
abstract class BaseApiTest {

    /** 测试中新建账号使用的初始密码（满足「可见 ASCII」规则） */
    protected static final String PASSWORD = "Passw0rd!";
    /** 种子数据的三个角色，按插入顺序 id 为 1 / 2 / 3 */
    protected static final long ROLE_ADMIN = 1;
    protected static final long ROLE_OPERATOR = 2;
    protected static final long ROLE_VIEWER = 3;

    @Autowired
    MockMvc mockMvc;

    @Autowired
    ObjectMapper objectMapper;

    @Autowired
    private JdbcTemplate jdbc;

    private String adminToken;

    /**
     * 每个测试开始前清掉缓存的 token：其他用例可能改过 admin 的状态或密码。
     */
    @BeforeEach
    void resetAdminToken() {
        adminToken = null;
    }

    protected String adminToken() throws Exception {
        if (adminToken == null) {
            adminToken = login("admin", "admin123");
        }
        return adminToken;
    }

    protected String login(String username, String password) throws Exception {
        String json = body(postJson("/api/auth/login", Map.of("username", username, "password", password), null)
                .andExpect(status().isOk()));
        return stringAt(json, "$.data.token");
    }

    protected ResultActions postJson(String path, Object body, String token) throws Exception {
        return perform(post(path), body, token);
    }

    protected ResultActions putJson(String path, Object body, String token) throws Exception {
        return perform(put(path), body, token);
    }

    protected ResultActions getJson(String path, String token) throws Exception {
        return perform(get(path), null, token);
    }

    protected ResultActions deleteJson(String path, String token) throws Exception {
        return perform(delete(path), null, token);
    }

    /** 新建一个启用状态的用户，返回 id */
    protected long createUser(String username, String nickname, long roleId) throws Exception {
        return createUser(username, nickname, roleId, null, null);
    }

    protected long createUser(String username, String nickname, long roleId, String email, String phone) throws Exception {
        String json = body(postJson("/api/users", newUserRequest(username, nickname, roleId, email, phone), adminToken())
                .andExpect(status().isOk()));
        return longAt(json, "$.data.id");
    }

    /** 新增用户的请求体；email / phone 允许为 null */
    protected Map<String, Object> newUserRequest(String username, String nickname, long roleId,
                                                        String email, String phone) {
        Map<String, Object> req = new LinkedHashMap<>();
        // 仅给共享 H2 测试用户提供启用部门，不修改生产种子数据。
        jdbc.update("MERGE INTO sys_department (dept_code, dept_name, status, created_at, updated_at) "
                + "KEY(dept_code) VALUES ('qa_dept_fixture', '接口测试默认部门', 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)");
        req.put("deptId", jdbc.queryForObject(
                "SELECT id FROM sys_department WHERE dept_code = 'qa_dept_fixture'", Long.class));
        req.put("username", username);
        req.put("password", PASSWORD);
        req.put("nickname", nickname);
        req.put("email", email);
        req.put("phone", phone);
        req.put("roleId", roleId);
        req.put("status", 1);
        req.put("remark", "接口测试创建");
        return req;
    }

    /** 角色新增 / 编辑的请求体 */
    protected static Map<String, Object> roleRequest(String roleCode, String roleName, int status) {
        Map<String, Object> req = new LinkedHashMap<>();
        req.put("roleCode", roleCode);
        req.put("roleName", roleName);
        req.put("status", status);
        req.put("remark", "接口测试创建");
        return req;
    }

    protected static String body(ResultActions actions) throws Exception {
        return actions.andReturn().getResponse().getContentAsString(StandardCharsets.UTF_8);
    }

    protected static long longAt(String json, String path) {
        return ((Number) JsonPath.read(json, path)).longValue();
    }

    protected static String stringAt(String json, String path) {
        return JsonPath.read(json, path);
    }

    private ResultActions perform(MockHttpServletRequestBuilder request, Object body, String token) throws Exception {
        request.accept(MediaType.APPLICATION_JSON);
        if (body != null) {
            request.contentType(MediaType.APPLICATION_JSON).content(objectMapper.writeValueAsString(body));
        }
        if (token != null) {
            request.header("Authorization", "Bearer " + token);
        }
        return mockMvc.perform(request);
    }
}
