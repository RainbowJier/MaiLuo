package com.example.admin.module.user;

import com.example.admin.common.PageResult;
import com.example.admin.common.Result;
import com.example.admin.security.LoginUser;
import jakarta.validation.Valid;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/users")
public class UserController {

    private final UserService userService;

    public UserController(UserService userService) {
        this.userService = userService;
    }

    @GetMapping
    public Result<PageResult<UserVO>> page(UserQuery query) {
        return Result.ok(userService.page(query));
    }

    @GetMapping("/{id}")
    public Result<UserVO> get(@PathVariable long id) {
        return Result.ok(userService.getVO(id));
    }

    @PostMapping
    public Result<UserVO> create(@Valid @RequestBody UserCreateRequest req) {
        return Result.ok(userService.create(req));
    }

    @PutMapping("/{id}")
    public Result<UserVO> update(@PathVariable long id, @Valid @RequestBody UserUpdateRequest req) {
        return Result.ok(userService.update(id, req));
    }

    @PutMapping("/{id}/status")
    public Result<Void> updateStatus(@PathVariable long id, @Valid @RequestBody UserStatusRequest req) {
        userService.updateStatus(id, req.status());
        return Result.ok();
    }

    @PutMapping("/{id}/password")
    public Result<Void> resetPassword(@PathVariable long id, @Valid @RequestBody UserPasswordRequest req) {
        userService.resetPassword(id, req.password());
        return Result.ok();
    }

    @DeleteMapping("/{id}")
    public Result<Void> delete(@PathVariable long id) {
        userService.delete(id, LoginUser.current());
        return Result.ok();
    }
}
