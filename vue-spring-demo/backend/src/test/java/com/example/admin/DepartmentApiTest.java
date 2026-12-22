package com.example.admin;

import com.jayway.jsonpath.JsonPath;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionStatus;
import org.springframework.transaction.support.DefaultTransactionDefinition;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 部门管理：树形查询与排序、关键字保留上级路径、状态筛选、编码唯一且不可改、
 * 同级同名校验、防循环层级、启停不级联、删除保护以及用户表单选项。
 */
class DepartmentApiTest extends BaseApiTest {

    @Autowired
    PlatformTransactionManager transactionManager;

    @Test
    void treeReturnsHierarchySortedBySortAndId() throws Exception {
        String rootJson = body(postJson("/api/departments",
                deptRequest("qa_dept_root_sort", "排序根部门", null, 10, 1, "根节点"), adminToken())
                .andExpect(status().isOk()));
        long rootId = longAt(rootJson, "$.data.id");
        assertThat(JsonPath.<Object>read(rootJson, "$.data.parentId")).isNull();
        assertThat(stringAt(rootJson, "$.data.deptCode")).isEqualTo("qa_dept_root_sort");

        createDept("qa_dept_child_late", "排序子部门后", rootId, 20, 1);
        long earlyId = createDept("qa_dept_child_early", "排序子部门前", rootId, 5, 1);
        long sameSortId = createDept("qa_dept_child_tie", "排序子部门并列", rootId, 5, 1);

        String tree = body(getJson("/api/departments/tree", adminToken()).andExpect(status().isOk()));
        List<String> childCodes = JsonPath.read(tree,
                "$.data[?(@.id == " + rootId + ")].children[*].deptCode");
        assertThat(childCodes).containsExactly(
                "qa_dept_child_early",
                "qa_dept_child_tie",
                "qa_dept_child_late");

        List<Long> childIds = longListAt(tree,
                "$.data[?(@.id == " + rootId + ")].children[*].id");
        assertThat(childIds.get(0)).isEqualTo(earlyId);
        assertThat(childIds.get(1)).isEqualTo(sameSortId);

        String detail = body(getJson("/api/departments/" + earlyId, adminToken()).andExpect(status().isOk()));
        assertThat(stringAt(detail, "$.data.parentName")).isEqualTo("排序根部门");

        getJson("/api/departments/999999", adminToken())
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.code").value(404));
    }

    @Test
    void treeKeywordKeepsAncestorPathAndStatusFiltersCorrectly() throws Exception {
        long topId = createDept("qa_dept_path_top", "路径顶级部", null, 1, 1);
        long midId = createDept("qa_dept_path_mid", "路径中级部", topId, 1, 1);
        long leafId = createDept("qa_dept_path_leaf", "独有叶子部门", midId, 1, 1);
        long siblingId = createDept("qa_dept_path_other", "无关兄弟部门", topId, 2, 1);
        long disabledChildId = createDept("qa_dept_path_off", "停用子部门", topId, 3, 0);

        // 关键字按名称命中叶子节点：保留 top -> mid -> leaf 路径，不含无关兄弟节点
        String byName = body(getJson("/api/departments/tree?keyword=独有叶子", adminToken())
                .andExpect(status().isOk()));
        assertThat(longListAt(byName, "$.data[?(@.id == " + topId + ")].id"))
                .containsExactly(topId);
        assertThat(longListAt(byName, "$.data[?(@.id == " + topId + ")].children[*].id"))
                .containsExactly(midId);
        assertThat(longListAt(byName, "$.data[?(@.id == " + topId + ")].children[0].children[*].id"))
                .containsExactly(leafId);
        assertThat(byName).doesNotContain("qa_dept_path_other");

        // 关键字按编码命中（大小写不敏感）
        String byCode = body(getJson("/api/departments/tree?keyword=QA_DEPT_PATH_LEAF", adminToken())
                .andExpect(status().isOk()));
        assertThat(longListAt(byCode, "$.data[?(@.id == " + topId + ")].id"))
                .containsExactly(topId);

        // 未命中返回空数组
        String empty = body(getJson("/api/departments/tree?keyword=nonexistent_dept_xyz", adminToken())
                .andExpect(status().isOk()));
        assertThat(JsonPath.<List<Object>>read(empty, "$.data")).isEmpty();

        // status=0：停用子部门命中，并保留其启用的上级路径
        String disabledTree = body(getJson("/api/departments/tree?status=0", adminToken())
                .andExpect(status().isOk()));
        assertThat(longListAt(disabledTree, "$.data[?(@.id == " + topId + ")].children[*].id"))
                .containsExactly(disabledChildId);

        // status=1：不包含停用子部门
        String enabledTree = body(getJson("/api/departments/tree?status=1", adminToken())
                .andExpect(status().isOk()));
        assertThat(longListAt(enabledTree, "$.data[?(@.id == " + topId + ")].children[*].id"))
                .contains(midId, siblingId).doesNotContain(disabledChildId);
    }

    @Test
    void createValidatesDuplicateCodeSiblingNameAndParent() throws Exception {
        long parentA = createDept("qa_dept_dup_a", "销售部测试", null, 0, 1);
        long parentB = createDept("qa_dept_dup_b", "技术部测试", null, 1, 1);

        // 编码重复 -> 409
        postJson("/api/departments",
                deptRequest("qa_dept_dup_a", "重复编码部门", null, 0, 1, null), adminToken())
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value(409))
                .andExpect(jsonPath("$.message").value("部门编码已存在"));

        // 编码格式非法 / 名称为空 -> 400
        postJson("/api/departments",
                deptRequest("Bad-Code", "非法编码", null, 0, 1, null), adminToken())
                .andExpect(status().isBadRequest());
        postJson("/api/departments",
                deptRequest("qa_dept_blank_name", "", null, 0, 1, null), adminToken())
                .andExpect(status().isBadRequest());

        // 同级同名（顶级） -> 409
        postJson("/api/departments",
                deptRequest("qa_dept_same_root", "销售部测试", null, 0, 1, null), adminToken())
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value(409))
                .andExpect(jsonPath("$.message").value("同一上级部门下已存在同名部门"));

        // 同级同名（同一父节点下） -> 409
        createDept("qa_dept_child_a1", "研发组", parentA, 0, 1);
        postJson("/api/departments",
                deptRequest("qa_dept_child_a2", "研发组", parentA, 1, 1, null), adminToken())
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value(409))
                .andExpect(jsonPath("$.message").value("同一上级部门下已存在同名部门"));

        // 不同上级同名允许
        createDept("qa_dept_child_b1", "研发组", parentB, 0, 1);

        // 上级部门不存在 -> 400
        postJson("/api/departments",
                deptRequest("qa_dept_bad_parent", "无上级部门", 999999L, 0, 1, null), adminToken())
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value(400))
                .andExpect(jsonPath("$.message").value("上级部门不存在"));
    }

    @Test
    void updatePreventsCyclesAndKeepsDeptCodeImmutable() throws Exception {
        long salesId = createDept("qa_dept_cycle_sales", "循环测试销售部", null, 0, 1);
        long eastId = createDept("qa_dept_cycle_east", "循环测试华东", salesId, 0, 1);
        long shId = createDept("qa_dept_cycle_sh", "循环测试上海", eastId, 0, 1);

        // 不能选择自身作为上级
        putJson("/api/departments/" + salesId,
                deptRequest("qa_dept_cycle_sales", "循环测试销售部", salesId, 0, 1, null), adminToken())
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value(409))
                .andExpect(jsonPath("$.message").value("不能选择当前部门或其下级部门作为上级部门"));

        // 不能选择直接下级或更深下级作为上级
        putJson("/api/departments/" + salesId,
                deptRequest("qa_dept_cycle_sales", "循环测试销售部", eastId, 0, 1, null), adminToken())
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value(409))
                .andExpect(jsonPath("$.message").value("不能选择当前部门或其下级部门作为上级部门"));
        putJson("/api/departments/" + salesId,
                deptRequest("qa_dept_cycle_sales", "循环测试销售部", shId, 0, 1, null), adminToken())
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value(409))
                .andExpect(jsonPath("$.message").value("不能选择当前部门或其下级部门作为上级部门"));

        // 原有层级保持不变
        String salesAfter = body(getJson("/api/departments/" + salesId, adminToken()).andExpect(status().isOk()));
        assertThat(JsonPath.<Object>read(salesAfter, "$.data.parentId")).isNull();

        // 编辑时修改 deptCode 被忽略，其余字段正常更新
        putJson("/api/departments/" + eastId,
                deptRequest("qa_dept_should_ignore", "循环测试华东-改", salesId, 9, 1, "已更新备注"), adminToken())
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.deptCode").value("qa_dept_cycle_east"))
                .andExpect(jsonPath("$.data.deptName").value("循环测试华东-改"))
                .andExpect(jsonPath("$.data.sort").value(9))
                .andExpect(jsonPath("$.data.remark").value("已更新备注"));

        // 上级不存在 / 目标不存在
        putJson("/api/departments/" + eastId,
                deptRequest("qa_dept_cycle_east", "循环测试华东-改", 999999L, 9, 1, null), adminToken())
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.message").value("上级部门不存在"));
        putJson("/api/departments/999999",
                deptRequest("qa_dept_missing", "不存在", null, 0, 1, null), adminToken())
                .andExpect(status().isNotFound());
    }

    @Test
    void toggleStatusDoesNotCascadeChildrenOrClearUserAssignment() throws Exception {
        long parentId = createDept("qa_dept_st_parent", "启停父部门", null, 0, 1);
        long childId = createDept("qa_dept_st_child", "启停子部门", parentId, 0, 1);
        long userId = createUserInDept("u_dept_st", "启停归属用户", ROLE_OPERATOR, parentId);

        // 停用父部门：子部门仍启用，已有用户归属不变
        putJson("/api/departments/" + parentId + "/status", Map.of("status", 0), adminToken())
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value(0));

        String childAfterParentOff = body(getJson("/api/departments/" + childId, adminToken())
                .andExpect(status().isOk()));
        assertThat(longAt(childAfterParentOff, "$.data.status")).isEqualTo(1);

        String userAfterParentOff = body(getJson("/api/users/" + userId, adminToken())
                .andExpect(status().isOk()));
        assertThat(longAt(userAfterParentOff, "$.data.deptId")).isEqualTo(parentId);
        assertThat(stringAt(userAfterParentOff, "$.data.deptName")).isEqualTo("启停父部门");

        // 父部门停用时，阻止将新用户分配到其下级部门
        postJson("/api/users", userRequestWithDept("u_dept_st_new", "新用户被拒", ROLE_VIEWER, childId), adminToken())
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value(400))
                .andExpect(jsonPath("$.message").value("停用部门不能作为用户的归属部门"));

        // 停用子部门后重新启用父部门：不自动启用子部门
        putJson("/api/departments/" + childId + "/status", Map.of("status", 0), adminToken())
                .andExpect(status().isOk());
        putJson("/api/departments/" + parentId + "/status", Map.of("status", 1), adminToken())
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.status").value(1));

        String childAfterParentOn = body(getJson("/api/departments/" + childId, adminToken())
                .andExpect(status().isOk()));
        assertThat(longAt(childAfterParentOn, "$.data.status")).isEqualTo(0);

        // 非法状态值 -> 400
        putJson("/api/departments/" + parentId + "/status", Map.of("status", 2), adminToken())
                .andExpect(status().isBadRequest());
    }

    @Test
    void deleteProtectsDepartmentsWithUsersOrChildren() throws Exception {
        long withUserId = createDept("qa_dept_del_user", "删除保护有用户", null, 0, 1);
        long userId = createUserInDept("u_dept_del_guard", "占用部门用户", ROLE_VIEWER, withUserId);

        // 部门下仍有用户 -> 409
        deleteJson("/api/departments/" + withUserId, adminToken())
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value(409))
                .andExpect(jsonPath("$.message").value("该部门下仍有用户，无法删除"));

        // 释放用户后可删除
        deleteJson("/api/users/" + userId, adminToken()).andExpect(status().isOk());
        deleteJson("/api/departments/" + withUserId, adminToken()).andExpect(status().isOk());
        getJson("/api/departments/" + withUserId, adminToken()).andExpect(status().isNotFound());

        // 部门下仍有下级部门 -> 409
        long parentId = createDept("qa_dept_del_parent", "删除保护父部门", null, 0, 1);
        long childId = createDept("qa_dept_del_child", "删除保护子部门", parentId, 0, 1);
        deleteJson("/api/departments/" + parentId, adminToken())
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value(409))
                .andExpect(jsonPath("$.message").value("该部门下仍有下级部门，无法删除"));

        // 先删子再删父
        deleteJson("/api/departments/" + childId, adminToken()).andExpect(status().isOk());
        deleteJson("/api/departments/" + parentId, adminToken()).andExpect(status().isOk());
        deleteJson("/api/departments/999999", adminToken()).andExpect(status().isNotFound());
    }

    @Test
    void concurrentDeleteWaitsForNewUserAndChildReferences() throws Exception {
        long userDept = createDept("qa_dept_race_user", "并发用户部门", null, 0, 1);
        long parentDept = createDept("qa_dept_race_parent", "并发父部门", null, 0, 1);
        String token = adminToken();
        Map<String, Object> user = userRequestWithDept("u_dept_race", "并发用户", ROLE_VIEWER, userDept);
        assertDeleteWaitsForReference(userDept, token, () ->
                postJson("/api/users", user, token).andExpect(status().isOk()));
        assertDeleteWaitsForReference(parentDept, token, () ->
                postJson("/api/departments", deptRequest("qa_dept_race_child", "并发子部门", parentDept, 0, 1, null), token)
                        .andExpect(status().isOk()));

        long moveUserDept = createDept("qa_dept_race_user_move", "并发用户迁入部门", null, 0, 1);
        long userId = createUserInDept("u_dept_race_move", "并发迁移用户", ROLE_VIEWER, userDept);
        Map<String, Object> userUpdate = new LinkedHashMap<>();
        userUpdate.put("nickname", "并发迁移用户");
        userUpdate.put("roleId", ROLE_VIEWER);
        userUpdate.put("deptId", moveUserDept);
        userUpdate.put("status", 1);
        assertDeleteWaitsForReference(moveUserDept, token, () ->
                putJson("/api/users/" + userId, userUpdate, token).andExpect(status().isOk()));

        long moveParent = createDept("qa_dept_race_move_parent", "并发迁入父部门", null, 0, 1);
        long moveChild = createDept("qa_dept_race_move_child", "并发迁移子部门", null, 0, 1);
        assertDeleteWaitsForReference(moveParent, token, () ->
                putJson("/api/departments/" + moveChild,
                        deptRequest("qa_dept_race_move_child", "并发迁移子部门", moveParent, 0, 1, null), token)
                        .andExpect(status().isOk()));
    }

    private void assertDeleteWaitsForReference(long deptId, String token, CheckedAction createReference) throws Exception {
        ExecutorService executor = Executors.newSingleThreadExecutor();
        TransactionStatus tx = transactionManager.getTransaction(new DefaultTransactionDefinition());
        try {
            createReference.run();
            CountDownLatch started = new CountDownLatch(1);
            Future<Integer> deletion = executor.submit(() -> {
                started.countDown();
                return deleteJson("/api/departments/" + deptId, token).andReturn().getResponse().getStatus();
            });
            assertThat(started.await(5, TimeUnit.SECONDS)).isTrue();
            assertThatThrownBy(() -> deletion.get(300, TimeUnit.MILLISECONDS)).isInstanceOf(TimeoutException.class);
            transactionManager.commit(tx);
            assertThat(deletion.get(10, TimeUnit.SECONDS)).isEqualTo(409);
            getJson("/api/departments/" + deptId, token).andExpect(status().isOk());
        } finally {
            if (!tx.isCompleted()) {
                transactionManager.rollback(tx);
            }
            executor.shutdownNow();
        }
    }

    @FunctionalInterface
    private interface CheckedAction {
        void run() throws Exception;
    }

    @Test
    void optionsReturnsOnlyEnabledDepartments() throws Exception {
        long enabledId = createDept("qa_dept_opt_on", "选项启用部门", null, 0, 1);
        long disabledId = createDept("qa_dept_opt_off", "选项停用部门", null, 1, 0);
        long childId = createDept("qa_dept_opt_child", "停用父部门的子部门", disabledId, 0, 1);
        long grandchildId = createDept("qa_dept_opt_grandchild", "停用祖先的孙部门", childId, 0, 1);
        long enabledChildId = createDept("qa_dept_opt_enabled_child", "启用父部门的子部门", enabledId, 0, 1);

        String options = body(getJson("/api/departments/options", adminToken()).andExpect(status().isOk()));
        List<Long> ids = longListAt(options, "$.data[*].id");
        assertThat(ids).contains(enabledId, enabledChildId).doesNotContain(disabledId, childId, grandchildId);
        putJson("/api/departments/" + disabledId + "/status", Map.of("status", 1), adminToken())
                .andExpect(status().isOk());
        String enabledOptions = body(getJson("/api/departments/options", adminToken()).andExpect(status().isOk()));
        assertThat(longListAt(enabledOptions, "$.data[*].id")).contains(disabledId, childId, grandchildId);

        List<String> names = JsonPath.read(options, "$.data[?(@.id == " + enabledId + ")].deptName");
        assertThat(names).containsExactly("选项启用部门");
    }

    private long createDept(String deptCode, String deptName, Long parentId, int sort, int status) throws Exception {
        String json = body(postJson("/api/departments",
                deptRequest(deptCode, deptName, parentId, sort, status, "接口测试创建"), adminToken())
                .andExpect(status().isOk()));
        return longAt(json, "$.data.id");
    }

    private long createUserInDept(String username, String nickname, long roleId, long deptId) throws Exception {
        String json = body(postJson("/api/users",
                userRequestWithDept(username, nickname, roleId, deptId), adminToken())
                .andExpect(status().isOk()));
        return longAt(json, "$.data.id");
    }

    private static Map<String, Object> deptRequest(String deptCode, String deptName, Long parentId,
                                                   Integer sort, int status, String remark) {
        Map<String, Object> req = new LinkedHashMap<>();
        req.put("deptCode", deptCode);
        req.put("deptName", deptName);
        req.put("parentId", parentId);
        req.put("sort", sort);
        req.put("status", status);
        req.put("remark", remark);
        return req;
    }

    private Map<String, Object> userRequestWithDept(String username, String nickname, long roleId, long deptId) {
        Map<String, Object> req = newUserRequest(username, nickname, roleId, null, null);
        req.put("deptId", deptId);
        return req;
    }

    private static List<Long> longListAt(String json, String path) {
        List<Number> values = JsonPath.read(json, path);
        return values.stream().map(Number::longValue).toList();
    }
}
