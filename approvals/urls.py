from rest_framework.routers import SimpleRouter

from .views import ApprovalViewSet

router = SimpleRouter()
router.register("", ApprovalViewSet, basename="approval")
urlpatterns = router.urls
