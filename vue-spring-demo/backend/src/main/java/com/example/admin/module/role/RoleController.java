package com.example.admin.module.role;

import com.example.admin.common.PageResult;
import com.example.admin.common.Result;
import jakarta.validation.Valid;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;

@RestController
@RequestMapping("/api/roles")
public class RoleController {

    private final RoleService roleService;

    public RoleController(RoleService roleService) {
        this.roleService = roleService;
    }

    @GetMapping
    public Result<PageResult<RoleVO>> page(RoleQuery query) {
        return Result.ok(roleService.page(query));
    }

    /** 下拉选择用：全部角色（不分页） */
    @GetMapping("/all")
    public Result<List<RoleVO>> listAll() {
        return Result.ok(roleService.listAll());
    }

    @PostMapping
    public Result<RoleVO> create(@Valid @RequestBody RoleRequest req) {
        return Result.ok(roleService.create(req));
    }

    @PutMapping("/{id}")
    public Result<RoleVO> update(@PathVariable long id, @Valid @RequestBody RoleRequest req) {
        return Result.ok(roleService.update(id, req));
    }

    @DeleteMapping("/{id}")
    public Result<Void> delete(@PathVariable long id) {
        roleService.delete(id);
        return Result.ok();
    }
}
