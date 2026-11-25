static int file_only() {
  return 1;
}

static int file_only_var;

namespace {
int anon_only() {
  return 2;
}

class HiddenInAnon {
public:
  int member() { return 3; }
};
}  // namespace

int visible() {
  return 0;
}
