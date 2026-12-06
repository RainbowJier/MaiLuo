package com.example.admin.module.role;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.baomidou.mybatisplus.core.toolkit.Wrappers;
import com.baomidou.mybatisplus.extension.plugins.pagination.Page;
import com.example.admin.common.BusinessException;
import com.example.admin.common.PageResult;
import com.example.admin.common.Status;
import com.example.admin.common.Texts;
import com.example.admin.module.user.User;
import com.example.admin.module.user.UserMapper;
import org.springframework.stereotype.Service;

import java.time.LocalDateTime;
import java.util.List;
import java.util.Optional;

@Service
public class RoleService {

    /** 内置角色：不可删除、不可停用 */
    public static final String BUILTIN_ADMIN_ROLE = "admin";

    private final RoleMapper roleMapper;
    private final UserMapper userMapper;

    public RoleService(RoleMapper roleMapper, UserMapper userMapper) {
        this.roleMapper = roleMapper;
        this.userMapper = userMapper;
    }

    public PageResult<RoleVO> page(RoleQuery query) {
        String keyword = Texts.trimToNull(query.getKeyword());
        LambdaQueryWrapper<Role> wrapper = Wrappers.lambdaQuery();
        if (keyword != null) {
            wrapper.and(w -> w.like(Role::getRoleCode, keyword).or().like(Role::getRoleName, keyword));
        }
        wrapper.eq(query.getStatus() != null, Role::getStatus, query.getStatus());
        wrapper.orderByDesc(Role::getId);
        Page<Role> page = roleMapper.selectPage(new Page<>(query.getSafePage(), query.getSafeSize()), wrapper);
        return new PageResult<>(page.getRecords().stream().map(RoleVO::of).toList(),
                page.getTotal(), page.getCurrent(), page.getSize());
    }

    /** 供下拉选择：返回全部角色（含已停用），编辑用户时才能回显其现有角色 */
    public List<RoleVO> listAll() {
        return roleMapper.selectList(Wrappers.<Role>lambdaQuery().orderByAsc(Role::getId))
                .stream().map(RoleVO::of).toList();
    }

    public RoleVO create(RoleRequest req) {
        if (findByCode(req.roleCode()).isPresent()) {
            throw BusinessException.conflict("角色编码已存在");
        }
        Role role = new Role();
        role.setRoleCode(req.roleCode());
        role.setRoleName(req.roleName().trim());
        role.setRemark(Texts.trimToNull(req.remark()));
        applyStatus(role, req.status());
        roleMapper.insert(role);
        return RoleVO.of(getExisting(role.getId()));
    }

    /** 角色编码创建后不可修改：用户表通过 role_id 引用它 */
    public RoleVO update(long id, RoleRequest req) {
        Role role = getExisting(id);
        applyStatus(role, req.status());
        roleMapper.update(null, Wrappers.<Role>lambdaUpdate()
                .eq(Role::getId, id)
                .set(Role::getRoleName, req.roleName().trim())
                .set(Role::getStatus, role.getStatus())
                .set(Role::getRemark, Texts.trimToNull(req.remark()))
                .set(Role::getUpdatedAt, LocalDateTime.now()));
        return RoleVO.of(getExisting(id));
    }

    public void delete(long id) {
        Role role = getExisting(id);
        if (BUILTIN_ADMIN_ROLE.equals(role.getRoleCode())) {
            throw BusinessException.conflict("内置角色不可删除");
        }
        // 没有物理外键，引用关系由应用层保证
        Long inUse = userMapper.selectCount(Wrappers.<User>lambdaQuery().eq(User::getRoleId, id));
        if (inUse != null && inUse > 0) {
            throw BusinessException.conflict("该角色下仍有 " + inUse + " 个用户，无法删除");
        }
        roleMapper.deleteById(id);
    }

    public Role getExisting(long id) {
        Role role = roleMapper.selectById(id);
        if (role == null) {
            throw BusinessException.notFound("角色不存在");
        }
        return role;
    }

    public Optional<Role> findByCode(String roleCode) {
        return Optional.ofNullable(roleMapper.selectOne(
                Wrappers.<Role>lambdaQuery().eq(Role::getRoleCode, roleCode)));
    }

    private static void applyStatus(Role role, Integer status) {
        int normalized = Status.require(status);
        if (normalized == Status.DISABLED && BUILTIN_ADMIN_ROLE.equals(role.getRoleCode())) {
            throw BusinessException.conflict("内置角色不可停用");
        }
        role.setStatus(normalized);
    }
}
