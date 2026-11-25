#pragma once

namespace kernel {

struct task_struct {
  int pid;
  void run(int state);
  static int count;
};

enum class task_state : int { running, sleeping };

using task_ptr = task_struct *;

#define container_of(ptr, type, member) ((type *)((char *)(ptr) - offsetof(type, member)))

int schedule(task_struct *task);

extern int (*callback)(int);
extern int ext_value;
int first_value, second_value;

}  // namespace kernel

#ifdef CONFIG_SMP
int smp_call(int cpu);
#else
int up_call(int cpu);
#endif
