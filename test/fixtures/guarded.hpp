#ifndef GUARDED_SAMPLE_H
#define GUARDED_SAMPLE_H

struct guarded_type {
  int value;
};

int guarded_function(guarded_type *item);

#endif
