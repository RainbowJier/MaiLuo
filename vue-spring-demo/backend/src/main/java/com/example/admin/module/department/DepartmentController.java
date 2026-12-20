package com.example.admin.module.department;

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
@RequestMapping("/api/departments")
public class DepartmentController {

    private final DepartmentService departmentService;

    public DepartmentController(DepartmentService departmentService) {
        this.departmentService = departmentService;
    }

    @GetMapping("/tree")
    public Result<List<DepartmentVO>> tree(DepartmentQuery query) {
        return Result.ok(departmentService.tree(query));
    }

    /** 供用户表单选择：仅返回启用部门 */
    @GetMapping("/options")
    public Result<List<DepartmentVO.Option>> options() {
        return Result.ok(departmentService.options());
    }

    @GetMapping("/{id}")
    public Result<DepartmentVO> detail(@PathVariable long id) {
        return Result.ok(departmentService.getById(id));
    }

    @PostMapping
    public Result<DepartmentVO> create(@Valid @RequestBody DepartmentRequest req) {
        return Result.ok(departmentService.create(req));
    }

    @PutMapping("/{id}")
    public Result<DepartmentVO> update(@PathVariable long id, @Valid @RequestBody DepartmentRequest req) {
        return Result.ok(departmentService.update(id, req));
    }

    @PutMapping("/{id}/status")
    public Result<DepartmentVO> updateStatus(@PathVariable long id, @Valid @RequestBody DepartmentStatusRequest req) {
        return Result.ok(departmentService.updateStatus(id, req));
    }

    @DeleteMapping("/{id}")
    public Result<Void> delete(@PathVariable long id) {
        departmentService.delete(id);
        return Result.ok();
    }
}
