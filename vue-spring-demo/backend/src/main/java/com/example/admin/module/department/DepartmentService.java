package com.example.admin.module.department;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.baomidou.mybatisplus.core.conditions.query.QueryWrapper;
import com.baomidou.mybatisplus.core.toolkit.Wrappers;
import com.example.admin.common.BusinessException;
import com.example.admin.common.Status;
import com.example.admin.common.Texts;
import com.example.admin.module.user.User;
import com.example.admin.module.user.UserMapper;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;

@Service
public class DepartmentService {

    /** 部门层级深度上限 */
    public static final int MAX_DEPTH = 10;

    private final DepartmentMapper departmentMapper;
    private final UserMapper userMapper;

    public DepartmentService(DepartmentMapper departmentMapper, UserMapper userMapper) {
        this.departmentMapper = departmentMapper;
        this.userMapper = userMapper;
    }

    /**
     * 查询部门树：同级按 sort 升序、id 升序；keyword 模糊匹配编码或名称并保留上级路径；支持 status 筛选。
     */
    public List<DepartmentVO> tree(DepartmentQuery query) {
        List<Department> all = listOrdered();
        if (all.isEmpty()) {
            return List.of();
        }
        Map<Long, Department> byId = indexById(all);
        String keyword = Texts.trimToNull(query.getKeyword());
        Integer statusFilter = query.getStatus();

        Set<Long> includedIds = new HashSet<>();
        if (keyword == null && statusFilter == null) {
            includedIds.addAll(byId.keySet());
        } else {
            String lowerKeyword = keyword == null ? null : keyword.toLowerCase(Locale.ROOT);
            for (Department dept : all) {
                boolean matchKeyword = lowerKeyword == null
                        || containsIgnoreCase(dept.getDeptCode(), lowerKeyword)
                        || containsIgnoreCase(dept.getDeptName(), lowerKeyword);
                boolean matchStatus = statusFilter == null || Objects.equals(dept.getStatus(), statusFilter);
                if (matchKeyword && matchStatus) {
                    includeWithAncestors(dept, byId, includedIds);
                }
            }
        }
        if (includedIds.isEmpty()) {
            return List.of();
        }

        Map<Long, List<Department>> childrenMap = new HashMap<>();
        List<Department> roots = new ArrayList<>();
        for (Department dept : all) {
            if (!includedIds.contains(dept.getId())) {
                continue;
            }
            Long parentId = dept.getParentId();
            if (parentId == null || !includedIds.contains(parentId)) {
                roots.add(dept);
            } else {
                childrenMap.computeIfAbsent(parentId, k -> new ArrayList<>()).add(dept);
            }
        }
        return roots.stream()
                .map(root -> buildNode(root, byId, childrenMap, new HashSet<>()))
                .toList();
    }

    public DepartmentVO getById(long id) {
        Department dept = getExisting(id);
        return DepartmentVO.of(dept, resolveParentName(dept.getParentId()));
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public DepartmentVO create(DepartmentRequest req) {
        if (findByCode(req.deptCode()).isPresent()) {
            throw BusinessException.conflict("部门编码已存在");
        }
        String deptName = req.deptName().trim();
        Long parentId = req.parentId();
        int sort = req.sort() == null ? 0 : req.sort();
        int status = Status.require(req.status());
        String remark = Texts.trimToNull(req.remark());

        Department parent = null;
        if (parentId != null) {
            parent = departmentMapper.lockById(parentId);
            if (parent == null) {
                throw BusinessException.badRequest("上级部门不存在");
            }
        }
        checkSiblingNameUnique(parentId, deptName, null);

        if (parentId != null) {
            Map<Long, Department> byId = indexById(listOrdered());
            int depth = countAncestors(parentId, byId, null) + 1;
            if (depth > MAX_DEPTH) {
                throw BusinessException.badRequest("部门层级深度不能超过 " + MAX_DEPTH + " 级");
            }
        }

        Department dept = new Department();
        dept.setDeptCode(req.deptCode());
        dept.setDeptName(deptName);
        dept.setParentId(parentId);
        dept.setSort(sort);
        dept.setStatus(status);
        dept.setRemark(remark);
        departmentMapper.insert(dept);
        return DepartmentVO.of(getExisting(dept.getId()), parent == null ? null : parent.getDeptName());
    }

    /** 部门编码创建后不可修改；禁止形成循环层级 */
    @Transactional(isolation = Isolation.READ_COMMITTED)
    public DepartmentVO update(long id, DepartmentRequest req) {
        Department existing = getExisting(id);
        String deptName = req.deptName().trim();
        Long parentId = req.parentId();
        int sort = req.sort() == null ? (existing.getSort() == null ? 0 : existing.getSort()) : req.sort();
        int status = Status.require(req.status());
        String remark = Texts.trimToNull(req.remark());

        String parentName = null;
        if (parentId != null) {
            if (parentId.equals(id)) {
                throw BusinessException.conflict("不能选择当前部门或其下级部门作为上级部门");
            }
            Department parent = departmentMapper.lockById(parentId);
            if (parent == null) {
                throw BusinessException.badRequest("上级部门不存在");
            }
            parentName = parent.getDeptName();

            List<Department> all = listOrdered();
            Map<Long, Department> byId = indexById(all);
            int ancestorDepth = countAncestors(parentId, byId, id);
            int subtreeOffset = maxDescendantOffset(id, buildChildrenIndex(all), new HashSet<>());
            if (ancestorDepth + 1 + subtreeOffset > MAX_DEPTH) {
                throw BusinessException.badRequest("部门层级深度不能超过 " + MAX_DEPTH + " 级");
            }
        }
        checkSiblingNameUnique(parentId, deptName, id);

        departmentMapper.update(null, Wrappers.<Department>lambdaUpdate()
                .eq(Department::getId, id)
                .set(Department::getDeptName, deptName)
                .set(Department::getParentId, parentId)
                .set(Department::getSort, sort)
                .set(Department::getStatus, status)
                .set(Department::getRemark, remark)
                .set(Department::getUpdatedAt, LocalDateTime.now()));
        return DepartmentVO.of(getExisting(id), parentName);
    }

    /** 仅切换当前部门状态，不级联启停下级部门，不改变已有用户归属 */
    public DepartmentVO updateStatus(long id, DepartmentStatusRequest req) {
        getExisting(id);
        int normalized = Status.require(req.status());
        departmentMapper.update(null, Wrappers.<Department>lambdaUpdate()
                .eq(Department::getId, id)
                .set(Department::getStatus, normalized)
                .set(Department::getUpdatedAt, LocalDateTime.now()));
        return getById(id);
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public void delete(long id) {
        // 引用写入方也锁定此行，确保检查和删除之间不能新增引用。
        if (departmentMapper.lockById(id) == null) {
            throw BusinessException.notFound("部门不存在");
        }
        Long inUse = userMapper.selectCount(new QueryWrapper<User>().eq("dept_id", id));
        if (inUse != null && inUse > 0) {
            throw BusinessException.conflict("该部门下仍有用户，无法删除");
        }
        Long children = departmentMapper.selectCount(
                Wrappers.<Department>lambdaQuery().eq(Department::getParentId, id));
        if (children != null && children > 0) {
            throw BusinessException.conflict("该部门下仍有下级部门，无法删除");
        }
        departmentMapper.deleteById(id);
    }

    /** 供用户表单选择：仅返回自身及全部上级均启用的部门。 */
    public List<DepartmentVO.Option> options() {
        List<Department> all = listOrdered();
        Map<Long, Department> byId = indexById(all);
        return all.stream()
                .filter(dept -> hasEnabledPath(dept, byId))
                .map(DepartmentVO.Option::of)
                .toList();
    }

    private static boolean hasEnabledPath(Department dept, Map<Long, Department> byId) {
        Set<Long> visited = new HashSet<>();
        Department current = dept;
        while (current != null && visited.add(current.getId())) {
            if (!Objects.equals(current.getStatus(), Status.ENABLED)) {
                return false;
            }
            Long parentId = current.getParentId();
            if (parentId == null) {
                return true;
            }
            current = byId.get(parentId);
        }
        return false;
    }

    public Department getExisting(long id) {
        Department dept = departmentMapper.selectById(id);
        if (dept == null) {
            throw BusinessException.notFound("部门不存在");
        }
        return dept;
    }

    public Optional<Department> findByCode(String deptCode) {
        return Optional.ofNullable(departmentMapper.selectOne(
                Wrappers.<Department>lambdaQuery().eq(Department::getDeptCode, deptCode)));
    }

    private List<Department> listOrdered() {
        return departmentMapper.selectList(Wrappers.<Department>lambdaQuery()
                .orderByAsc(Department::getSort)
                .orderByAsc(Department::getId));
    }

    private void checkSiblingNameUnique(Long parentId, String deptName, Long excludeId) {
        LambdaQueryWrapper<Department> wrapper = Wrappers.<Department>lambdaQuery()
                .eq(Department::getDeptName, deptName);
        if (parentId == null) {
            wrapper.isNull(Department::getParentId);
        } else {
            wrapper.eq(Department::getParentId, parentId);
        }
        if (excludeId != null) {
            wrapper.ne(Department::getId, excludeId);
        }
        Long count = departmentMapper.selectCount(wrapper);
        if (count != null && count > 0) {
            throw BusinessException.conflict("同一上级部门下已存在同名部门");
        }
    }

    private String resolveParentName(Long parentId) {
        if (parentId == null) {
            return null;
        }
        Department parent = departmentMapper.selectById(parentId);
        return parent == null ? null : parent.getDeptName();
    }

    private static Map<Long, Department> indexById(List<Department> all) {
        Map<Long, Department> byId = new HashMap<>(all.size());
        for (Department dept : all) {
            byId.put(dept.getId(), dept);
        }
        return byId;
    }

    private static Map<Long, List<Department>> buildChildrenIndex(List<Department> all) {
        Map<Long, List<Department>> childrenMap = new HashMap<>();
        for (Department dept : all) {
            if (dept.getParentId() != null) {
                childrenMap.computeIfAbsent(dept.getParentId(), k -> new ArrayList<>()).add(dept);
            }
        }
        return childrenMap;
    }

    private static void includeWithAncestors(Department dept, Map<Long, Department> byId, Set<Long> includedIds) {
        Department current = dept;
        while (current != null && includedIds.add(current.getId())) {
            Long parentId = current.getParentId();
            current = parentId == null ? null : byId.get(parentId);
        }
    }

    private static DepartmentVO buildNode(Department dept,
                                          Map<Long, Department> byId,
                                          Map<Long, List<Department>> childrenMap,
                                          Set<Long> visiting) {
        if (!visiting.add(dept.getId())) {
            return DepartmentVO.of(dept, null, List.of());
        }
        try {
            Department parent = dept.getParentId() == null ? null : byId.get(dept.getParentId());
            String parentName = parent == null ? null : parent.getDeptName();
            List<Department> kids = childrenMap.getOrDefault(dept.getId(), List.of());
            List<DepartmentVO> childVos = kids.stream()
                    .map(child -> buildNode(child, byId, childrenMap, visiting))
                    .toList();
            return DepartmentVO.of(dept, parentName, childVos);
        } finally {
            visiting.remove(dept.getId());
        }
    }

    /**
     * 统计从 startId 向上到顶级节点的层级数（含 startId 本身）。
     * 若 forbiddenId 非空且在祖先链路中出现，则判定为循环层级并抛出 409。
     */
    private static int countAncestors(Long startId, Map<Long, Department> byId, Long forbiddenId) {
        Set<Long> visited = new HashSet<>();
        Long currentId = startId;
        int depth = 0;
        while (currentId != null) {
            if (forbiddenId != null && forbiddenId.equals(currentId)) {
                throw BusinessException.conflict("不能选择当前部门或其下级部门作为上级部门");
            }
            if (!visited.add(currentId)) {
                throw BusinessException.conflict("不能选择当前部门或其下级部门作为上级部门");
            }
            Department current = byId.get(currentId);
            if (current == null) {
                break;
            }
            depth++;
            currentId = current.getParentId();
        }
        return depth;
    }

    /** 计算某节点子树向下延伸的最大层数（无子节点时为 0） */
    private static int maxDescendantOffset(Long nodeId,
                                           Map<Long, List<Department>> childrenMap,
                                           Set<Long> visiting) {
        if (!visiting.add(nodeId)) {
            return 0;
        }
        try {
            List<Department> kids = childrenMap.getOrDefault(nodeId, List.of());
            int max = 0;
            for (Department child : kids) {
                int candidate = 1 + maxDescendantOffset(child.getId(), childrenMap, visiting);
                if (candidate > max) {
                    max = candidate;
                }
            }
            return max;
        } finally {
            visiting.remove(nodeId);
        }
    }

    private static boolean containsIgnoreCase(String value, String lowerKeyword) {
        return value != null && value.toLowerCase(Locale.ROOT).contains(lowerKeyword);
    }
}
