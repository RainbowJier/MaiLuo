package com.example.admin.module.department;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.baomidou.mybatisplus.core.toolkit.Wrappers;
import org.apache.ibatis.annotations.Mapper;

@Mapper
public interface DepartmentMapper extends BaseMapper<Department> {
    default Department lockById(Long id) {
        return selectOne(Wrappers.<Department>lambdaQuery()
                .eq(Department::getId, id).last("FOR UPDATE"));
    }
}
