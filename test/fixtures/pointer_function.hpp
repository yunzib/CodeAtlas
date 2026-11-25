struct View {};

struct Holder {
  View *findById(int id) const;
};

View *findById(int id);
int (*callback)(int);
