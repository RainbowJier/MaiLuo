package com.example.admin.module.auth;

import com.example.admin.common.BusinessException;
import com.example.admin.common.Result;
import com.example.admin.common.Status;
import com.example.admin.module.user.User;
import com.example.admin.module.user.UserService;
import com.example.admin.module.user.UserVO;
import com.example.admin.security.LoginUser;
import jakarta.validation.Valid;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;

@RestController
@RequestMapping("/api/auth")
public class AuthController {

    private final AuthService authService;
    private final UserService userService;

    public AuthController(AuthService authService, UserService userService) {
        this.authService = authService;
        this.userService = userService;
    }

    @PostMapping("/login")
    public Result<LoginResponse> login(@Valid @RequestBody LoginRequest req) {
        return Result.ok(authService.login(req));
    }

    /** 前端刷新页面后用它恢复登录态与用户信息 */
    @GetMapping("/me")
    public Result<UserVO> me() {
        String username = LoginUser.current().username();
        User user = userService.findByUsername(username)
                .orElseThrow(() -> BusinessException.unauthorized("登录信息已失效，请重新登录"));
        // 令牌还在有效期内，但账号已被停用：按未登录处理，让前端清掉令牌回到登录页
        if (user.getStatus() == null || user.getStatus() != Status.ENABLED) {
            throw BusinessException.unauthorized("账号已停用，请联系管理员");
        }
        return Result.ok(userService.toVOs(List.of(user)).get(0));
    }
}
