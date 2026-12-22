package com.example.admin.module.user;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.baomidou.mybatisplus.core.toolkit.Wrappers;
import com.baomidou.mybatisplus.extension.plugins.pagination.Page;
import com.example.admin.common.BusinessException;
import com.example.admin.common.PageResult;
import com.example.admin.common.Status;
import com.example.admin.common.Texts;
import com.example.admin.module.department.Department;
import com.example.admin.module.department.DepartmentMapper;
import com.example.admin.module.role.Role;
import com.example.admin.module.role.RoleMapper;
import com.example.admin.security.LoginUser;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

import java.time.LocalDateTime;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.function.Function;
import java.util.stream.Collectors;

@Service
public class UserService {

    /** 内置超管账号：不可删除、不可停用 */
    public static final String BUILTIN_ADMIN = "admin";

    private final UserMapper userMapper;
    private final RoleMapper roleMapper;
    private final DepartmentMapper departmentMapper;
    private final PasswordEncoder passwordEncoder;

    public UserService(UserMapper userMapper,
                       RoleMapper roleMapper,
                       DepartmentMapper departmentMapper,
                       PasswordEncoder passwordEncoder) {
        this.userMapper = userMapper;
        this.roleMapper = roleMapper;
        this.departmentMapper = departmentMapper;
        this.passwordEncoder = passwordEncoder;
    }

    public Optional<User> findByUsername(String username) {
        return Optional.ofNullable(userMapper.selectOne(
                Wrappers.<User>lambdaQuery().eq(User::getUsername, username)));
    }

    public User getExisting(long id) {
        User user = userMapper.selectById(id);
        if (user == null) {
            throw BusinessException.notFound("用户不存在");
        }
        return user;
    }

    public UserVO getVO(long id) {
        return toVOs(List.of(getExisting(id))).get(0);
    }

    public PageResult<UserVO> page(UserQuery query) {
        String keyword = Texts.trimToNull(query.getKeyword());
        LambdaQueryWrapper<User> wrapper = Wrappers.lambdaQuery();
        if (keyword != null) {
            wrapper.and(w -> w.like(User::getUsername, keyword)
                    .or().like(User::getNickname, keyword)
                    .or().like(User::getPhone, keyword));
        }
        wrapper.eq(query.getStatus() != null, User::getStatus, query.getStatus());
        wrapper.eq(query.getRoleId() != null, User::getRoleId, query.getRoleId());
        wrapper.eq(query.getDeptId() != null, User::getDeptId, query.getDeptId());
        wrapper.orderByDesc(User::getId);
        Page<User> page = userMapper.selectPage(new Page<>(query.getSafePage(), query.getSafeSize()), wrapper);
        return new PageResult<>(toVOs(page.getRecords()), page.getTotal(), page.getCurrent(), page.getSize());
    }

    /** 最近新增的若干个用户（id 自增，倒序即最新） */
    public List<UserVO> recent(int limit) {
        return toVOs(userMapper.selectList(
                Wrappers.<User>lambdaQuery().orderByDesc(User::getId).last("LIMIT " + limit)));
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public UserVO create(UserCreateRequest req) {
        if (findByUsername(req.username()).isPresent()) {
            throw BusinessException.conflict("用户名已存在");
        }
        Role role = requireRole(req.roleId());
        Department dept = requireDepartment(req.deptId());
        ensureDepartmentEnabled(dept);
        User user = new User();
        user.setUsername(req.username());
        user.setPassword(passwordEncoder.encode(req.password()));
        user.setNickname(req.nickname().trim());
        user.setEmail(Texts.trimToNull(req.email()));
        user.setPhone(Texts.trimToNull(req.phone()));
        user.setRoleId(role.getId());
        user.setDeptId(dept.getId());
        applyStatus(user, req.status());
        user.setRemark(Texts.trimToNull(req.remark()));
        userMapper.insert(user);
        return getVO(user.getId());
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public UserVO update(long id, UserUpdateRequest req) {
        User user = getExisting(id);
        applyStatus(user, req.status());
        Role role = requireRole(req.roleId());
        if (BUILTIN_ADMIN.equals(user.getUsername()) && !Objects.equals(user.getRoleId(), role.getId())) {
            throw BusinessException.conflict("内置管理员的角色不可变更");
        }
        Long deptId = req.deptId();
        if (deptId != null) {
            boolean unchanged = Objects.equals(user.getDeptId(), deptId);
            Department dept = requireDepartment(deptId);
            if (!unchanged) {
                ensureDepartmentEnabled(dept);
            }
        }
        // 逐列显式 SET：可选字段留空时要能真正清空（updateById 会跳过 null 字段）
        userMapper.update(null, Wrappers.<User>lambdaUpdate()
                .eq(User::getId, id)
                .set(User::getNickname, req.nickname().trim())
                .set(User::getEmail, Texts.trimToNull(req.email()))
                .set(User::getPhone, Texts.trimToNull(req.phone()))
                .set(User::getRoleId, role.getId())
                .set(req.deptIdPresent(), User::getDeptId, deptId)
                .set(User::getStatus, user.getStatus())
                .set(User::getRemark, Texts.trimToNull(req.remark()))
                .set(User::getUpdatedAt, LocalDateTime.now()));
        return getVO(id);
    }

    public void updateStatus(long id, Integer status) {
        User user = getExisting(id);
        applyStatus(user, status);
        userMapper.update(null, Wrappers.<User>lambdaUpdate()
                .eq(User::getId, id)
                .set(User::getStatus, user.getStatus())
                .set(User::getUpdatedAt, LocalDateTime.now()));
    }

    public void resetPassword(long id, String rawPassword) {
        User user = getExisting(id);
        if (BUILTIN_ADMIN.equals(user.getUsername())) {
            throw BusinessException.conflict("内置管理员的密码不可在此重置");
        }
        userMapper.update(null, Wrappers.<User>lambdaUpdate()
                .eq(User::getId, id)
                .set(User::getPassword, passwordEncoder.encode(rawPassword))
                .set(User::getUpdatedAt, LocalDateTime.now()));
    }

    public void delete(long id, LoginUser operator) {
        User user = getExisting(id);
        if (BUILTIN_ADMIN.equals(user.getUsername())) {
            throw BusinessException.conflict("内置管理员不可删除");
        }
        if (Objects.equals(user.getId(), operator.id())) {
            throw BusinessException.conflict("不能删除当前登录账号");
        }
        userMapper.deleteById(id);
    }

    /** 批量把用户转成 VO，角色和部门信息各一次查出后在内存里关联（避免 N+1） */
    public List<UserVO> toVOs(List<User> users) {
        if (users.isEmpty()) {
            return List.of();
        }
        Set<Long> roleIds = users.stream().map(User::getRoleId).filter(Objects::nonNull).collect(Collectors.toSet());
        Map<Long, Role> roles = roleIds.isEmpty() ? Map.of()
                : roleMapper.selectByIds(roleIds).stream().collect(Collectors.toMap(Role::getId, Function.identity()));
        Set<Long> deptIds = users.stream().map(User::getDeptId).filter(Objects::nonNull).collect(Collectors.toSet());
        Map<Long, Department> departments = deptIds.isEmpty() ? Map.of()
                : departmentMapper.selectByIds(deptIds).stream().collect(Collectors.toMap(Department::getId, Function.identity()));
        return users.stream()
                .map(user -> UserVO.of(
                        user,
                        user.getRoleId() == null ? null : roles.get(user.getRoleId()),
                        user.getDeptId() == null ? null : departments.get(user.getDeptId())))
                .toList();
    }

    private Role requireRole(Long roleId) {
        Role role = roleId == null ? null : roleMapper.selectById(roleId);
        if (role == null) {
            throw BusinessException.badRequest("角色不存在");
        }
        return role;
    }

    private Department requireDepartment(Long deptId) {
        Department dept = deptId == null ? null : departmentMapper.lockById(deptId);
        if (dept == null) {
            throw BusinessException.badRequest("部门不存在");
        }
        return dept;
    }

    /** 校验部门及其上级链路均为启用状态，防止向停用部门或其下级分配用户 */
    private void ensureDepartmentEnabled(Department dept) {
        Set<Long> visited = new HashSet<>();
        Department current = dept;
        while (current != null && visited.add(current.getId())) {
            if (!Objects.equals(current.getStatus(), Status.ENABLED)) {
                throw BusinessException.badRequest("停用部门不能作为用户的归属部门");
            }
            Long parentId = current.getParentId();
            current = parentId == null ? null : departmentMapper.selectById(parentId);
        }
    }

    private static void applyStatus(User user, Integer status) {
        int normalized = Status.require(status);
        if (normalized == Status.DISABLED && BUILTIN_ADMIN.equals(user.getUsername())) {
            throw BusinessException.conflict("内置管理员不可停用");
        }
        user.setStatus(normalized);
    }
}
