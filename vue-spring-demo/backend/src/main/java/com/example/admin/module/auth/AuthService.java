package com.example.admin.module.auth;

import com.example.admin.common.BusinessException;
import com.example.admin.common.Status;
import com.example.admin.module.user.User;
import com.example.admin.module.user.UserService;
import com.example.admin.module.user.UserVO;
import com.example.admin.security.JwtService;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;

import java.util.List;

@Service
public class AuthService {

    /** 账号不存在时也走一遍同样的 BCrypt 比对，抹平两种失败的时间差，增加账号枚举成本 */
    private static final String DUMMY_HASH = "$2a$10$Co1Tp/Nr4RJJIFlQeW1GvuD0nBxclVobzC7kSPR3eHGPzRLUI/Jzq";

    private final UserService userService;
    private final JwtService jwtService;
    private final PasswordEncoder passwordEncoder;

    public AuthService(UserService userService, JwtService jwtService, PasswordEncoder passwordEncoder) {
        this.userService = userService;
        this.jwtService = jwtService;
        this.passwordEncoder = passwordEncoder;
    }

    public LoginResponse login(LoginRequest req) {
        User user = userService.findByUsername(req.username()).orElse(null);
        boolean passwordOk = passwordEncoder.matches(req.password(), user != null ? user.getPassword() : DUMMY_HASH);
        // 「账号不存在」与「密码错误」返回同一提示，避免接口被用来枚举账号
        if (user == null || !passwordOk) {
            throw BusinessException.unauthorized("用户名或密码错误");
        }
        if (user.getStatus() == null || user.getStatus() != Status.ENABLED) {
            throw BusinessException.forbidden("账号已停用，请联系管理员");
        }
        UserVO vo = userService.toVOs(List.of(user)).get(0);
        return new LoginResponse(jwtService.issue(vo), vo);
    }
}
