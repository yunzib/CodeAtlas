export module kwik.lazy;

export namespace kwik::view {

export class LazyListRow {
public:
  Size onMeasure(Constraints constraints);
};

}  // namespace kwik::view

namespace view = kwik::view;

Size kwik::view::LazyListRow::onMeasure(Constraints constraints) {
  if (children.empty()) return {0, 0};
  return children.front()->measure(constraints);
}
