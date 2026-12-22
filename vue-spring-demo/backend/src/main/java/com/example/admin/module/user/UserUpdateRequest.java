package com.example.admin.module.user;

import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;

import static com.example.admin.common.Rules.EMAIL_MESSAGE;
import static com.example.admin.common.Rules.EMAIL_PATTERN;
import static com.example.admin.common.Rules.PHONE_MESSAGE;
import static com.example.admin.common.Rules.PHONE_PATTERN;

/**
 * 编辑用户入参：用户名与密码不在这里修改（密码走「重置密码」接口）。
 */
public class UserUpdateRequest {
        @NotBlank(message = "昵称不能为空")
        @Size(max = 30, message = "昵称最多 30 个字符")
        private String nickname;

        @Size(max = 100, message = "邮箱最多 100 个字符")
        @Pattern(regexp = EMAIL_PATTERN, message = EMAIL_MESSAGE)
        private String email;

        @Pattern(regexp = PHONE_PATTERN, message = PHONE_MESSAGE)
        private String phone;

        @NotNull(message = "请选择角色")
        private Long roleId;

        private Long deptId;

        private boolean deptIdPresent;

        @NotNull(message = "请选择状态")
        @Min(value = 0, message = "状态取值只能为 0 或 1")
        @Max(value = 1, message = "状态取值只能为 0 或 1")
        private Integer status;

        @Size(max = 200, message = "备注最多 200 个字符")
        private String remark;

        public String nickname() { return nickname; }
        public String email() { return email; }
        public String phone() { return phone; }
        public Long roleId() { return roleId; }
        public Long deptId() { return deptId; }
        public boolean deptIdPresent() { return deptIdPresent; }
        public Integer status() { return status; }
        public String remark() { return remark; }

        public void setNickname(String nickname) { this.nickname = nickname; }
        public void setEmail(String email) { this.email = email; }
        public void setPhone(String phone) { this.phone = phone; }
        public void setRoleId(Long roleId) { this.roleId = roleId; }
        public void setDeptId(Long deptId) { this.deptId = deptId; this.deptIdPresent = true; }
        public void setStatus(Integer status) { this.status = status; }
        public void setRemark(String remark) { this.remark = remark; }
}
