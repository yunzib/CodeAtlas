int checked(int value) pre(value > 0) post(result: result > 0) {
  return value + 1;
}

constexpr auto reflected = ^^int;
constexpr auto spliced = [:reflected:];
