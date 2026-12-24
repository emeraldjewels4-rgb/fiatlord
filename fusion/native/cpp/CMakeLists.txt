cmake_minimum_required(VERSION 3.16)
project(FusionBytecode LANGUAGES CXX)

add_executable(fusion-bytecode-cpp main.cpp)
set_target_properties(fusion-bytecode-cpp PROPERTIES
    CXX_STANDARD 17
    CXX_STANDARD_REQUIRED YES
    CXX_EXTENSIONS NO
)
